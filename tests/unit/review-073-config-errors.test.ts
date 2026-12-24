import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = path.join(os.tmpdir(), `writ-review-073-config-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')
process.env.WRIT_SKIP_MIGRATION = '1'
process.env.WRIT_OPENCODE_BIN = path.join(root, 'missing-opencode-bin')

const config = await import('../../src/core/config.js')
const injection = await import('../../src/core/skill-injection.js')
const db = await import('../../src/core/db.js')
const { CONFIG_PATH } = await import('../../src/core/paths.js')

beforeAll(() => {
  injection.setInjectionServiceProcessResolverForTests(async () => ({ kind: 'not-running' }))
})

afterAll(async () => {
  injection.setInjectionServiceProcessResolverForTests(null)
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
})

describe('config and injection meta write failures', () => {
  it('throws CONFIG_WRITE_FAILED instead of silently reverting config and exposes meta write failures', async () => {
    await config.updateAppConfig({ usage: { enabled: true } })
    const dbPath = db.getDbPath()
    db.closeAppDb()
    for (const suffix of ['', '-wal', '-shm']) {
      await fs.rm(`${dbPath}${suffix}`, { force: true })
    }
    await fs.mkdir(dbPath, { recursive: true })
    try {
      const error = await config.updateAppConfig({ usage: { enabled: false } }).catch((caught) => caught)
      expect(error).toMatchObject({ code: 'CONFIG_WRITE_FAILED', status: 500 })
      const json = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8')) as { usage: { enabled: boolean } }
      expect(json.usage.enabled).toBe(true)

      await injection.writeInjectionMeta('review.test.meta', 'value')
      const status = await injection.getInjectionStatus()
      expect(status.metaErrors?.some((item) => item.includes('review.test.meta'))).toBe(true)
    } finally {
      await fs.rm(dbPath, { recursive: true, force: true })
      for (const suffix of ['-wal', '-shm']) await fs.rm(`${dbPath}${suffix}`, { force: true })
    }

    const saved = await config.updateAppConfig({ usage: { enabled: false } })
    expect(saved.usage.enabled).toBe(false)
    await injection.writeInjectionMeta('review.test.meta', 'ok')
    const statusAfter = await injection.getInjectionStatus()
    expect(statusAfter.metaErrors ?? []).toEqual([])
  })
})

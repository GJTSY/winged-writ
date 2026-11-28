import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { AppConfig } from '../shared/types.js'
import { getAppDb } from './db.js'
import {
  APP_DATA_DIR,
  BACKUPS_DIR,
  CLI_DIR,
  CONFIG_PATH,
  LOGS_DIR,
  TRASH_DIR
} from './paths.js'
import { ensureDir, pathExists, readJsonFile, writeJsonFile } from './fs-utils.js'

const AppConfigSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  api: z
    .object({
      enabled: z.boolean().default(true),
      port: z.number().int().min(1024).max(65535).default(47831),
      token: z.string().default('')
    })
    .default({ enabled: true, port: 47831, token: '' }),
  activation: z
    .object({
      syncEnabled: z.boolean().default(true),
      includeBuiltins: z.boolean().default(true),
      strict: z.boolean().default(false),
      injectIntro: z.boolean().default(true)
    })
    .default({ syncEnabled: true, includeBuiltins: true, strict: false, injectIntro: true }),
  backups: z
    .object({
      retentionDays: z.number().int().min(1).max(365).default(14),
      maxVersionsPerFile: z.number().int().min(1).max(200).default(30)
    })
    .default({ retentionDays: 14, maxVersionsPerFile: 30 }),
  ui: z.object({ theme: z.enum(['dark', 'light']).default('dark') }).default({ theme: 'dark' }),
  opencode: z
    .object({
      bin: z.string().default(''),
      mcpInstalled: z.boolean().default(false),
      cliInstalled: z.boolean().default(false)
    })
    .default({ bin: '', mcpInstalled: false, cliInstalled: false }),
  scanner: z
    .object({
      extraSources: z.array(z.string()).default([])
    })
    .default({ extraSources: [] }),
  usage: z
    .object({
      enabled: z.boolean().default(true)
    })
    .default({ enabled: true })
})

export const DEFAULT_CONFIG: AppConfig = AppConfigSchema.parse({})

function newToken(): string {
  return randomBytes(24).toString('base64url')
}

export async function ensureAppDirs(): Promise<void> {
  await Promise.all([
    ensureDir(APP_DATA_DIR),
    ensureDir(BACKUPS_DIR),
    ensureDir(TRASH_DIR),
    ensureDir(LOGS_DIR),
    ensureDir(CLI_DIR)
  ])
}

async function readConfigFromDb(): Promise<AppConfig | null> {
  try {
    const db = await getAppDb()
    const row = db.prepare('SELECT data FROM app_settings WHERE id = 1').get() as { data?: string } | undefined
    if (!row?.data) return null
    const parsed = AppConfigSchema.safeParse(JSON.parse(row.data))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

async function writeConfigToDb(config: AppConfig): Promise<void> {
  try {
    const db = await getAppDb()
    db.prepare(
      `INSERT INTO app_settings (id, data, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    ).run(JSON.stringify(config), Date.now())
  } catch {
    // JSON mirror remains the fallback.
  }
}

export async function loadAppConfig(): Promise<AppConfig> {
  await ensureAppDirs()
  const existing = await readConfigFromDb()
  if (existing) {
    let config = existing
    let changed = false
    if (!config.api.token) {
      config = { ...config, api: { ...config.api, token: newToken() } }
      changed = true
    }
    if (changed) {
      await writeConfigToDb(config)
      await writeJsonFile(CONFIG_PATH, config)
    }
    return config
  }

  const raw = await readJsonFile<unknown>(CONFIG_PATH, null)
  const parsed = AppConfigSchema.safeParse(raw ?? {})
  let config = parsed.success ? parsed.data : DEFAULT_CONFIG
  if (!config.api.token) config = { ...config, api: { ...config.api, token: newToken() } }
  await writeConfigToDb(config)
  await writeJsonFile(CONFIG_PATH, config)
  return config
}

export async function saveAppConfig(next: AppConfig): Promise<AppConfig> {
  const parsed = AppConfigSchema.parse(next)
  if (!parsed.api.token) parsed.api.token = newToken()
  await ensureAppDirs()
  await writeConfigToDb(parsed)
  await writeJsonFile(CONFIG_PATH, parsed)
  return parsed
}

export async function updateAppConfig(patch: {
  api?: Partial<AppConfig['api']>
  activation?: Partial<AppConfig['activation']>
  backups?: Partial<AppConfig['backups']>
  ui?: Partial<AppConfig['ui']>
  opencode?: Partial<AppConfig['opencode']>
  scanner?: Partial<AppConfig['scanner']>
  usage?: Partial<AppConfig['usage']>
}): Promise<AppConfig> {
  const current = await loadAppConfig()
  const next: AppConfig = {
    ...current,
    api: { ...current.api, ...(patch.api ?? {}) },
    activation: { ...current.activation, ...(patch.activation ?? {}) },
    backups: { ...current.backups, ...(patch.backups ?? {}) },
    ui: { ...current.ui, ...(patch.ui ?? {}) },
    opencode: { ...current.opencode, ...(patch.opencode ?? {}) },
    scanner: { ...current.scanner, ...(patch.scanner ?? {}) },
    usage: { ...current.usage, ...(patch.usage ?? {}) }
  }
  return saveAppConfig(next)
}

export async function rotateApiToken(): Promise<AppConfig> {
  const current = await loadAppConfig()
  return saveAppConfig({ ...current, api: { ...current.api, token: newToken() } })
}

export function getDataDir(): string {
  return APP_DATA_DIR
}

import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { AppConfig } from '../shared/types.js'
import { DEFAULT_APPEARANCE } from '../shared/appearance.js'
import { getAppDb } from './db.js'
import {
  APP_DATA_DIR,
  BACKUPS_DIR,
  BACKGROUNDS_DIR,
  CLI_DIR,
  CONFIG_PATH,
  LOGS_DIR,
  TRASH_DIR
} from './paths.js'
import { ensureDir, readJsonFile, setDefaultMaxBackupVersions, writeJsonFile } from './fs-utils.js'
import { normalizeDefaultProjectRoot } from './directories.js'
import { DEFAULT_DEFAULT_SKILL_IDS } from './builtin-skills.js'
import { AppError } from './errors.js'
import { withConfigLock, withInjectionStateLock } from './project-lock.js'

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
  injection: z
    .object({
      enabled: z.boolean().default(true),
      defaultSkillIds: z.array(z.string()).default([...DEFAULT_DEFAULT_SKILL_IDS])
    })
    .default({ enabled: true, defaultSkillIds: [...DEFAULT_DEFAULT_SKILL_IDS] }),
  backups: z
    .object({
      retentionDays: z.number().int().min(1).max(365).default(14),
      maxVersionsPerFile: z.number().int().min(1).max(200).default(30)
    })
    .default({ retentionDays: 14, maxVersionsPerFile: 30 }),
  ui: z
    .object({
      theme: z.enum(['dark', 'light']).default('dark'),
      appearance: z
        .object({
          background: z
            .object({
              kind: z.enum(['none', 'solid', 'gradient', 'image']).default('none'),
              color: z.string().default('#0b1220'),
              color2: z.string().default('#1a1030'),
              image: z.string().default(''),
              hash: z.string().default(''),
              fit: z.enum(['cover', 'contain', 'tile']).default('cover'),
              blur: z.number().min(0).max(40).default(0),
              dim: z.number().min(0).max(90).default(55),
              brightness: z.number().min(40).max(140).default(100),
              saturation: z.number().min(0).max(180).default(100)
            })
            .default({ ...DEFAULT_APPEARANCE.background }),
          palette: z
            .object({
              mode: z.enum(['auto', 'classic', 'manual']).default('classic'),
              seed: z.string().default(DEFAULT_APPEARANCE.palette.seed)
            })
            .default({ ...DEFAULT_APPEARANCE.palette })
        })
        .default({ ...DEFAULT_APPEARANCE })
    })
    .default({ theme: 'dark', appearance: { ...DEFAULT_APPEARANCE } }),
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
  projects: z
    .object({
      defaultRoot: z.string().nullable().default(null)
    })
    .default({ defaultRoot: null }),
  usage: z
    .object({
      enabled: z.boolean().default(true)
    })
    .default({ enabled: true })
})

export const DEFAULT_CONFIG: AppConfig = AppConfigSchema.parse({})

let lastConfigWriteAt = 0

export function getLastConfigWriteAt(): number {
  return lastConfigWriteAt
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

const SettingsPatchSchema = z
  .object({
    schemaVersion: z.literal(1),
    api: z
      .object({
        enabled: z.boolean(),
        port: z.number().int().min(1024).max(65535),
        token: z.string()
      })
      .partial()
      .strict(),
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
        defaultSkillIds: z.array(z.string().min(1))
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

export type SettingsPatch = z.infer<typeof SettingsPatchSchema>

function newToken(): string {
  return randomBytes(24).toString('base64url')
}

export async function ensureAppDirs(): Promise<void> {
  await Promise.all([
    ensureDir(APP_DATA_DIR),
    ensureDir(BACKUPS_DIR),
    ensureDir(BACKGROUNDS_DIR),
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
  } catch (error) {
    throw new AppError(
      'CONFIG_WRITE_FAILED',
      `保存配置到数据库失败：${error instanceof Error ? error.message : String(error)}`,
      500
    )
  }
}

export async function loadAppConfig(): Promise<AppConfig> {
  return withConfigLock(async () => {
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
        lastConfigWriteAt = Date.now()
      }
      setDefaultMaxBackupVersions(config.backups.maxVersionsPerFile)
      return config
    }

    const raw = await readJsonFile<unknown>(CONFIG_PATH, null)
    const parsed = AppConfigSchema.safeParse(raw ?? {})
    let config = parsed.success ? parsed.data : DEFAULT_CONFIG
    if (!config.api.token) config = { ...config, api: { ...config.api, token: newToken() } }
    await writeConfigToDb(config)
    await writeJsonFile(CONFIG_PATH, config)
    lastConfigWriteAt = Date.now()
    setDefaultMaxBackupVersions(config.backups.maxVersionsPerFile)
    return config
  })
}

export async function saveAppConfig(next: AppConfig): Promise<AppConfig> {
  return withConfigLock(async () => {
    const parsed = AppConfigSchema.parse(next)
    if (!parsed.api.token) parsed.api.token = newToken()
    await ensureAppDirs()
    await writeConfigToDb(parsed)
    await writeJsonFile(CONFIG_PATH, parsed)
    lastConfigWriteAt = Date.now()
    setDefaultMaxBackupVersions(parsed.backups.maxVersionsPerFile)
    return parsed
  })
}

export async function updateAppConfig(rawPatch: unknown): Promise<AppConfig> {
  const parsed = SettingsPatchSchema.safeParse(rawPatch ?? {})
  if (!parsed.success) {
    throw new AppError(
      'INVALID_SETTINGS_PATCH',
      `设置参数不正确：${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'patch'}: ${issue.message}`).join('; ')}`,
      400,
      parsed.error.issues
    )
  }
  const patch = parsed.data
  const applyPatch = () =>
    withConfigLock(async () => {
      const current = await loadAppConfig()
      let defaultRoot = current.projects.defaultRoot
      if (patch.projects?.defaultRoot !== undefined) {
        defaultRoot = await normalizeDefaultProjectRoot(patch.projects.defaultRoot)
      }
      const next: AppConfig = {
        ...current,
        api: { ...current.api, ...(patch.api ?? {}) },
        activation: { ...current.activation, ...(patch.activation ?? {}) },
        injection: {
          ...current.injection,
          ...(patch.injection ?? {}),
          defaultSkillIds: patch.injection?.defaultSkillIds
            ? [...new Set(patch.injection.defaultSkillIds.map((id) => id.trim()).filter(Boolean))]
            : current.injection.defaultSkillIds
        },
        backups: { ...current.backups, ...(patch.backups ?? {}) },
        ui: {
          ...current.ui,
          ...(patch.ui ?? {}),
          appearance: {
            ...current.ui.appearance,
            ...(patch.ui?.appearance ?? {}),
            background: {
              ...current.ui.appearance.background,
              ...(patch.ui?.appearance?.background ?? {})
            },
            palette: {
              ...current.ui.appearance.palette,
              ...(patch.ui?.appearance?.palette ?? {})
            }
          }
        },
        opencode: { ...current.opencode, ...(patch.opencode ?? {}) },
        scanner: { ...current.scanner, ...(patch.scanner ?? {}) },
        projects: { defaultRoot },
        usage: { ...current.usage, ...(patch.usage ?? {}) }
      }
      return saveAppConfig(next)
    })

  if (patch.injection !== undefined) {
    return withInjectionStateLock(async () => {
      const saved = await applyPatch()
      // 配置修改与状态重建同处 injection-state 临界区；使用不排队的内部实现，
      // 避免与正在等待该锁的外部 syncInjectionState 队列互相等待。动态导入避免循环依赖。
      const { syncInjectionStateLocked } = await import('./skill-injection.js')
      await syncInjectionStateLocked()
      return saved
    })
  }
  return applyPatch()
}

export async function rotateApiToken(): Promise<AppConfig> {
  return withConfigLock(async () => {
    const current = await loadAppConfig()
    return saveAppConfig({ ...current, api: { ...current.api, token: newToken() } })
  })
}

export function getDataDir(): string {
  return APP_DATA_DIR
}

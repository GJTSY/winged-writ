import type { InjectionStatus, Project } from '../shared/types.js'
import { LEGACY_BUILTIN_SKILL_IDS } from './builtin-skills.js'
import { loadAppConfig } from './config.js'
import { listProjects, readProjectSidecar, updateProject, writeProjectSidecar } from './projects.js'
import { clearProjectConfig, syncProjectConfig } from './activation.js'
import { withProjectLock } from './project-lock.js'
import {
  clearInjectionRestartRequired,
  getInjectionStatus,
  installInjectionPlugin,
  syncInjectionState,
  syncInjectionStateLocked,
  withInjectionMigrationBypass,
  writeInjectionMigrationErrors
} from './skill-injection.js'
import { withInjectionStateLock } from './project-lock.js'
import { restartOpencodeService } from './opencode.js'

export interface InjectionMigrationResult {
  migratedProjects: number
  cleanedPolicies: number
  errors: Array<{ projectId: string; projectName: string; error: string }>
}

type MigrationPluginResult = Awaited<ReturnType<typeof installInjectionPlugin>>
type MigrationSyncResult = Awaited<ReturnType<typeof syncInjectionState>>

/**
 * Idempotent 0.6 -> 0.7 migration:
 * - fold legacy includeBuiltins into explicit activeSkillIds (builtins are ordinary injections now)
 * - remove 羽书-managed legacy deny/allow policies while preserving user policies and instructions
 */
export async function migrateProjectsForInjection(): Promise<InjectionMigrationResult> {
  return withInjectionMigrationBypass(async () => {
    const result: InjectionMigrationResult = { migratedProjects: 0, cleanedPolicies: 0, errors: [] }
    const projects = await listProjects()
    for (const initial of projects) {
      try {
        if (initial.exists === false || (initial.pathState && initial.pathState !== 'ok')) continue
        const initialSidecar = await readProjectSidecar(initial.path).catch(() => ({}))
        const initialManaged = Array.isArray((initialSidecar as { managedPolicies?: unknown[] }).managedPolicies)
          ? ((initialSidecar as { managedPolicies?: unknown[] }).managedPolicies ?? [])
          : []
        if ((initial.injectionSchemaVersion ?? 0) >= 1 && initialManaged.length === 0) continue
        await withProjectLock(initial.id, async () => {
          const latest = (await listProjects()).find((item) => item.id === initial.id) ?? initial
          if (latest.exists === false || (latest.pathState && latest.pathState !== 'ok')) return
          let current: Project = latest
          const sidecarBefore = await readProjectSidecar(current.path).catch(() => ({}))
          const managedPoliciesBefore = Array.isArray((sidecarBefore as { managedPolicies?: unknown[] }).managedPolicies)
            ? ((sidecarBefore as { managedPolicies?: unknown[] }).managedPolicies ?? [])
            : []
          if ((latest.injectionSchemaVersion ?? 0) < 1) {
            const active = [
              ...new Set([
                ...latest.activeSkillIds,
                ...(latest.includeBuiltins ? LEGACY_BUILTIN_SKILL_IDS : [])
              ])
            ]
            current = await updateProject(latest.id, {
              activeSkillIds: active,
              injectionSchemaVersion: 1
            })
            result.migratedProjects += 1
          }
          if (managedPoliciesBefore.length > 0) {
            const managedPolicies = Array.isArray(
              (sidecarBefore as { managedPolicies?: unknown[] }).managedPolicies
            )
              ? ((sidecarBefore as { managedPolicies?: unknown[] }).managedPolicies ?? [])
              : []
            try {
              if (current.syncEnabled) {
                await syncProjectConfig(current)
              } else {
                await clearProjectConfig(current)
              }
              result.cleanedPolicies += 1
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              await writeProjectSidecar(current.path, {
                ...sidecarBefore,
                state: 'error',
                message: `旧策略清理失败，请重试同步：${message}`
              }).catch(() => undefined)
              result.errors.push({ projectId: current.id, projectName: current.name, error: message })
            }
          }
        })
      } catch (error) {
        result.errors.push({
          projectId: initial.id,
          projectName: initial.name,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
    if (result.migratedProjects > 0 || result.cleanedPolicies > 0 || result.errors.length > 0) {
      await writeInjectionMigrationErrors(
        result.errors.map((item) => `${item.projectName || item.projectId}: ${item.error}`)
      )
    }
    if (result.migratedProjects > 0 || result.cleanedPolicies > 0) {
      await syncInjectionState()
    }
    return result
  })
}

export async function ensureInjectionSetup(): Promise<InjectionMigrationResult> {
  const migration = await migrateProjectsForInjection()
  const errors = [...migration.errors]
  try {
    await withInjectionStateLock(async () => {
      await syncInjectionStateLocked()
      const config = await loadAppConfig()
      if (config.injection.enabled) {
        try {
          await installInjectionPlugin()
        } catch (error) {
          errors.push({
            projectId: '',
            projectName: 'OpenCode 注入插件',
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
    })
  } catch (error) {
    errors.push({
      projectId: '',
      projectName: '注入状态同步',
      error: error instanceof Error ? error.message : String(error)
    })
  }
  migration.errors = errors
  await writeInjectionMigrationErrors(errors.map((item) => `${item.projectName || item.projectId}: ${item.error}`))
  return migration
}

export async function repairInjectionSetup(): Promise<{
  plugin: MigrationPluginResult | null
  state: MigrationSyncResult
  migration: InjectionMigrationResult
}> {
  const migration = await migrateProjectsForInjection()
  const errors = [...migration.errors]
  let plugin: MigrationPluginResult | null = null
  let state: MigrationSyncResult
  try {
    const result = await withInjectionStateLock(async () => {
      const config = await loadAppConfig()
      const nextState = await syncInjectionStateLocked({ force: true })
      let nextPlugin: MigrationPluginResult | null = null
      if (config.injection.enabled) {
        nextPlugin = await installInjectionPlugin()
      }
      return { nextState, nextPlugin }
    })
    state = result.nextState
    plugin = result.nextPlugin
  } catch (error) {
    errors.push({
      projectId: '',
      projectName: 'OpenCode 注入插件',
      error: error instanceof Error ? error.message : String(error)
    })
    migration.errors = errors
    await writeInjectionMigrationErrors(errors.map((item) => `${item.projectName || item.projectId}: ${item.error}`))
    throw error
  }
  migration.errors = errors
  await writeInjectionMigrationErrors(errors.map((item) => `${item.projectName || item.projectId}: ${item.error}`))
  return { plugin, state, migration }
}

export async function restartOpencodeForInjection(): Promise<InjectionStatus> {
  const result = await restartOpencodeService()
  if (!result.ok) {
    throw new Error(`重启 OpenCode 服务失败：${result.error ?? '未知错误'}`)
  }
  await clearInjectionRestartRequired()
  return getInjectionStatus()
}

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
  writeInjectionMigrationErrors
} from './skill-injection.js'
import { restartOpencodeService } from './opencode.js'

export interface InjectionMigrationResult {
  migratedProjects: number
  cleanedPolicies: number
  errors: Array<{ projectId: string; projectName: string; error: string }>
}

/**
 * Idempotent 0.6 -> 0.7 migration:
 * - fold legacy includeBuiltins into explicit activeSkillIds (builtins are ordinary injections now)
 * - remove 羽书-managed legacy deny/allow policies while preserving user policies and instructions
 */
export async function migrateProjectsForInjection(): Promise<InjectionMigrationResult> {
  const result: InjectionMigrationResult = { migratedProjects: 0, cleanedPolicies: 0, errors: [] }
  const projects = await listProjects()
  for (const initial of projects) {
    try {
      await withProjectLock(initial.id, async () => {
        const latest = (await listProjects()).find((item) => item.id === initial.id) ?? initial
        if (latest.exists === false || (latest.pathState && latest.pathState !== 'ok')) return
        let current: Project = latest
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
        const sidecar = await readProjectSidecar(current.path).catch(() => ({}))
        const managedPolicies = Array.isArray((sidecar as { managedPolicies?: unknown[] }).managedPolicies)
          ? ((sidecar as { managedPolicies?: unknown[] }).managedPolicies ?? [])
          : []
        if (managedPolicies.length > 0) {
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
              ...sidecar,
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
  await writeInjectionMigrationErrors(
    result.errors.map((item) => `${item.projectName || item.projectId}: ${item.error}`)
  )
  await syncInjectionState()
  return result
}

export async function ensureInjectionSetup(): Promise<InjectionMigrationResult> {
  const migration = await migrateProjectsForInjection()
  const config = await loadAppConfig()
  await syncInjectionState()
  if (config.injection.enabled) {
    try {
      await installInjectionPlugin()
    } catch (error) {
      migration.errors.push({
        projectId: '',
        projectName: 'OpenCode 注入插件',
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
  return migration
}

export async function repairInjectionSetup(): Promise<{
  plugin: Awaited<ReturnType<typeof installInjectionPlugin>> | null
  state: Awaited<ReturnType<typeof syncInjectionState>>
  migration: InjectionMigrationResult
}> {
  const migration = await migrateProjectsForInjection()
  const config = await loadAppConfig()
  const state = await syncInjectionState({ force: true })
  const plugin = config.injection.enabled ? await installInjectionPlugin() : null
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

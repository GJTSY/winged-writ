import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const root = path.join(os.tmpdir(), `writ-injection-test-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')

const configModule = await import('../../src/core/config.js')
const injection = await import('../../src/core/skill-injection.js')
const migration = await import('../../src/core/injection-migration.js')
const pluginSource = await import('../../src/core/skill-injection-plugin-source.js')
const opencode = await import('../../src/core/opencode.js')
const db = await import('../../src/core/db.js')
const intro = await import('../../src/core/intro.js')

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined)
})

async function writeProjectFixture(
  projectDir: string,
  projectId: string,
  options: { activeSkillIds?: string[]; includeBuiltins?: boolean; injectionSchemaVersion?: number } = {}
) {
  const timestamp = new Date().toISOString()
  const manifest = {
    schemaVersion: 1,
    id: projectId,
    name: 'Injection Project',
    path: projectDir,
    projectType: 'real',
    activeSkillIds: options.activeSkillIds ?? [],
    includeBuiltins: options.includeBuiltins !== false,
    strictSkills: false,
    syncEnabled: true,
    injectIntro: true,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...(options.injectionSchemaVersion !== undefined
      ? { injectionSchemaVersion: options.injectionSchemaVersion }
      : {})
  }
  await fs.mkdir(path.join(projectDir, '.writ'), { recursive: true })
  await fs.writeFile(path.join(projectDir, '.writ', 'project.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  const registryPath = path.join(process.env.WRIT_HOME!, 'projects.json')
  let registry: { schemaVersion: 1; projects: Array<{ id: string; path: string; name: string; lastOpenedAt: string }> }
  try {
    registry = JSON.parse(await fs.readFile(registryPath, 'utf8'))
  } catch {
    registry = { schemaVersion: 1, projects: [] }
  }
  registry.projects = registry.projects.filter((item) => item.id !== projectId && item.path !== projectDir)
  registry.projects.push({ id: projectId, path: projectDir, name: manifest.name, lastOpenedAt: timestamp })
  await fs.mkdir(path.dirname(registryPath), { recursive: true })
  await fs.writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8')
}

function createPluginContext(locationDir: string) {
  const transforms: Array<(editor: any) => void> = []
  const promptHooks: Array<(event: any) => Promise<void> | void> = []
  const requestHooks: Record<string, (event: any) => Promise<void> | void> = {}
  const permissionHooks: Array<(event: any) => Promise<void> | void> = []
  let reloads = 0
  let disposes = 0
  const ctx = {
    app: { version: '2.6.6' },
    location: {
      directory: locationDir,
      project: { directory: locationDir, canonical: locationDir }
    },
    options: {},
    skill: {
      transform: async (callback: (editor: any) => void) => {
        transforms.push(callback)
        return {
          dispose: async () => {
            disposes += 1
          }
        }
      },
      reload: async () => {
        reloads += 1
      },
      list: async () => ({ data: [] })
    },
    session: {
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        if (name === 'prompt') promptHooks.push(callback)
        else requestHooks[name] = callback
        return { dispose: async () => undefined }
      }
    },
    permission: {
      hook: async (_name: string, callback: (event: any) => Promise<void> | void) => {
        permissionHooks.push(callback)
        return { dispose: async () => undefined }
      }
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise(() => undefined)
        })
      })
    }
  }
  return {
    ctx,
    transforms,
    promptHooks,
    requestHooks,
    permissionHooks,
    getReloads: () => reloads,
    getDisposes: () => disposes
  }
}

describe('injection state and plugin lifecycle', () => {
  it('writes stable injection state and installs/removes the global OpenCode plugin', async () => {
    const projectDir = path.join(root, 'workspace', 'project-state')
    await writeProjectFixture(projectDir, 'prj_state', {
      activeSkillIds: ['global-a', 'opencode'],
      includeBuiltins: false
    })
    await configModule.updateAppConfig({ injection: { enabled: true, defaultSkillIds: ['opencode', 'report'] } })

    const first = await injection.syncInjectionState({ force: true })
    expect(first.changed).toBe(true)
    const state = injection.parseInjectionStateFile(JSON.parse(await fs.readFile(injection.injectionStatePath(), 'utf8')))
    expect(state?.schemaVersion).toBe(1)
    expect(state?.enabled).toBe(true)
    expect(state?.defaultSkillIds).toEqual(['opencode', 'report'])
    expect(state?.projects.find((item) => item.id === 'prj_state')?.activeSkillIds).toEqual(['global-a', 'opencode'])
    expect((await fs.stat(injection.injectionCatalogProbePath())).isDirectory()).toBe(true)

    const second = await injection.syncInjectionState()
    expect(second.changed).toBe(false)
    expect(second.revision).toBe(first.revision)

    const installed = await injection.installInjectionPlugin()
    expect(installed.changed).toBe(true)
    const pluginPath = injection.injectionPluginPath()
    expect(await fs.readFile(pluginPath, 'utf8')).toBe(pluginSource.INJECTION_PLUGIN_SOURCE)
    expect((await injection.installInjectionPlugin()).changed).toBe(false)
    expect((await injection.getInjectionStatus()).restartRequired).toBe(true)
    const pluginMtimeMs = (await fs.stat(pluginPath)).mtimeMs
    await fs.writeFile(
      injection.injectionRuntimePath(),
      `${JSON.stringify({
        pluginVersion: pluginSource.INJECTION_PLUGIN_VERSION,
        processStartedAt: pluginMtimeMs + 5000
      })}\n`,
      'utf8'
    )
    expect((await injection.getInjectionStatus()).restartRequired).toBe(false)
    await fs.writeFile(
      injection.injectionRuntimePath(),
      `${JSON.stringify({
        pluginVersion: pluginSource.INJECTION_PLUGIN_VERSION,
        processStartedAt: pluginMtimeMs - 10000
      })}\n`,
      'utf8'
    )
    expect((await injection.getInjectionStatus()).restartRequired).toBe(true)
    await fs.rm(injection.injectionRuntimePath(), { force: true })
    await injection.clearInjectionRestartRequired()
    expect((await injection.getInjectionStatus()).restartRequired).toBe(false)

    const removed = await injection.removeInjectionPlugin()
    expect(removed.removed).toBe(true)
    await expect(fs.stat(pluginPath)).rejects.toThrow()
    expect(removed.trashPath && (await fs.stat(removed.trashPath)).isFile()).toBe(true)

    const status = await injection.getInjectionStatus()
    expect(status.pluginInstalled).toBe(false)
    expect(status.stateValid).toBe(true)
  })

  it('removes hidden skills from the registry, marks allowed autoinvoke=true, and blocks hidden skill access', async () => {
    const projectDir = path.join(root, 'workspace', 'project-runtime')
    await fs.mkdir(projectDir, { recursive: true })
    const stateFile = injection.injectionStatePath()
    await fs.mkdir(path.dirname(stateFile), { recursive: true })
    await fs.writeFile(
      stateFile,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          revision: 'runtime-test',
          updatedAt: new Date().toISOString(),
          enabled: true,
          defaultSkillIds: ['opencode'],
          projects: [
            {
              id: 'prj_runtime',
              path: projectDir,
              canonicalPath: projectDir,
              injectionEnabled: true,
              activeSkillIds: ['proj-a']
            }
          ]
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    const pluginFile = path.join(root, 'runtime-plugin.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    const runtimeMarker = JSON.parse(await fs.readFile(injection.injectionRuntimePath(), 'utf8'))
    expect(runtimeMarker.pluginVersion).toBe(pluginSource.INJECTION_PLUGIN_VERSION)
    expect(typeof runtimeMarker.processStartedAt).toBe('number')

    expect(fake.transforms).toHaveLength(0)
    const promptEvent = {
      prompt: {
        skills: [{ id: 'proj-a' }, { id: 'global-a' }, { id: 'opencode' }, { id: 'mcp:skill' }]
      }
    }
    await fake.promptHooks[0](promptEvent)
    expect(promptEvent.prompt.skills.map((item: { id: string }) => item.id)).toEqual(['proj-a'])
    expect(fake.transforms).toHaveLength(1)

    const skills = [
      { id: 'proj-a', autoinvoke: true, description: 'project' },
      { id: 'global-a', autoinvoke: true, description: 'global' },
      { id: 'opencode', autoinvoke: false, description: 'builtin' },
      { id: 'mcp:skill', autoinvoke: true, description: 'mcp' }
    ]
    const removed: string[] = []
    const editor = {
      list: () => [...skills],
      update: (id: string, update: (skill: any) => void) => {
        const target = skills.find((item) => item.id === id)
        if (target) update(target)
      },
      remove: (id: string) => {
        const index = skills.findIndex((item) => item.id === id)
        if (index >= 0) {
          skills.splice(index, 1)
          removed.push(id)
        }
      }
    }
    fake.transforms[0](editor)
    expect(removed).toEqual(['global-a', 'opencode', 'mcp:skill'])
    expect(skills.map((item) => [item.id, item.autoinvoke])).toEqual([['proj-a', true]])

    const hidden = { action: 'skill', resources: ['global-a'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](hidden)
    expect(hidden.effect).toBe('deny')
    const hiddenVersion = { action: 'skill', resources: ['global-a@sha256:abc'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](hiddenVersion)
    expect(hiddenVersion.effect).toBe('deny')
    const allowed = { action: 'skill', resources: ['proj-a', 'proj-a@sha256:abc'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](allowed)
    expect(allowed.effect).toBe('allow')
    const otherAction = { action: 'read', resources: ['global-a'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](otherAction)
    expect(otherAction.effect).toBe('allow')

    cleanup()
  })

  it('falls back to autoinvoke=false when the editor cannot remove skills', async () => {
    const projectDir = path.join(root, 'workspace', 'project-runtime-fallback')
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(
      injection.injectionStatePath(),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          revision: 'fallback-test',
          updatedAt: new Date().toISOString(),
          enabled: true,
          defaultSkillIds: ['opencode'],
          projects: [
            {
              id: 'prj_fallback',
              path: projectDir,
              canonicalPath: projectDir,
              injectionEnabled: true,
              activeSkillIds: ['proj-a']
            }
          ]
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    const pluginFile = path.join(root, 'runtime-plugin-fallback.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-fallback`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    await fake.promptHooks[0]({ prompt: { skills: [{ id: 'proj-a' }, { id: 'global-a' }] } })
    const skills = [
      { id: 'proj-a', autoinvoke: false, description: 'project' },
      { id: 'global-a', autoinvoke: true, description: 'global' }
    ]
    fake.transforms[0]({
      list: () => skills,
      update: (id: string, update: (skill: any) => void) => {
        const target = skills.find((item) => item.id === id)
        if (target) update(target)
      }
    })
    expect(skills.map((item) => [item.id, item.autoinvoke])).toEqual([
      ['proj-a', true],
      ['global-a', false]
    ])
    cleanup()
  })

  it('keeps the complete registry untouched on the catalog probe location', async () => {
    const projectDir = path.join(root, 'workspace', 'project-runtime')
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(
      injection.injectionStatePath(),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          revision: 'probe-test',
          updatedAt: new Date().toISOString(),
          enabled: true,
          defaultSkillIds: ['opencode'],
          projects: [
            {
              id: 'prj_probe',
              path: projectDir,
              canonicalPath: projectDir,
              injectionEnabled: true,
              activeSkillIds: ['proj-a']
            }
          ]
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    const pluginFile = path.join(root, 'runtime-plugin-probe.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-probe`)
    const fake = createPluginContext(injection.injectionCatalogProbePath())
    const cleanup = await mod.default.setup(fake.ctx)
    const promptEvent = { prompt: { skills: [{ id: 'proj-a' }, { id: 'global-a' }] } }
    await fake.promptHooks[0](promptEvent)
    expect(promptEvent.prompt.skills.map((item: { id: string }) => item.id)).toEqual(['proj-a', 'global-a'])
    const skills = [
      { id: 'proj-a', autoinvoke: false, description: 'project' },
      { id: 'global-a', autoinvoke: false, description: 'global' }
    ]
    const removed: string[] = []
    fake.transforms[0]({
      list: () => skills,
      update: (id: string, update: (skill: any) => void) => {
        const target = skills.find((item) => item.id === id)
        if (target) update(target)
      },
      remove: (id: string) => removed.push(id)
    })
    expect(removed).toEqual([])
    expect(skills.map((item) => item.autoinvoke)).toEqual([false, false])
    const permission = { action: 'skill', resources: ['global-a'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](permission)
    expect(permission.effect).toBe('allow')
    cleanup()
  })

  it('encodes the OpenCode location as a query parameter instead of using --param', () => {
    expect(opencode.opencodeLocationApiPath('/api/skill', 'G:\\wegame')).toBe(
      '/api/skill?location%5Bdirectory%5D=G%3A%5Cwegame'
    )
  })

  it('fail-open when state file is invalid', async () => {
    const projectDir = path.join(root, 'workspace', 'project-invalid')
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(injection.injectionStatePath(), '{not-json', 'utf8')
    const pluginFile = path.join(root, 'runtime-plugin-invalid.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-invalid`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    await fake.promptHooks[0]({ prompt: { skills: [{ id: 'global-a' }] } })
    expect(fake.promptHooks).toHaveLength(1)
    expect(fake.transforms).toHaveLength(1)
    const skills = [{ id: 'global-a', autoinvoke: undefined as boolean | undefined }]
    const removed: string[] = []
    fake.transforms[0]({
      list: () => skills,
      update: (id: string, update: (skill: any) => void) => {
        const target = skills.find((item) => item.id === id)
        if (target) update(target)
      },
      remove: (id: string) => removed.push(id)
    })
    expect(removed).toEqual([])
    expect(skills[0].autoinvoke).toBeUndefined()
    const permission = { action: 'skill', resources: ['global-a'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](permission)
    expect(permission.effect).toBe('allow')
    cleanup()
  })
})

describe('0.6 -> 0.7 injection migration', () => {
  it('folds legacy builtins, preserves user policies/instructions, and is idempotent', async () => {
    const projectDir = path.join(root, 'workspace', 'project-migrate')
    await writeProjectFixture(projectDir, 'prj_migrate', {
      activeSkillIds: ['custom-skill'],
      includeBuiltins: true
    })
    const registryPath = path.join(process.env.WRIT_HOME!, 'projects.json')
    await fs.writeFile(
      registryPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          projects: [
            {
              id: 'prj_migrate',
              path: projectDir,
              name: 'Injection Project',
              lastOpenedAt: new Date().toISOString()
            }
          ]
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    await intro.writeProjectIntro(projectDir, intro.emptyIntro('Migration Project'))
    const configDir = path.join(projectDir, '.opencode')
    await fs.mkdir(configDir, { recursive: true })
    const configPath = path.join(configDir, 'opencode.json')
    const userPolicy = { action: 'skill.use', resource: 'user-defined', effect: 'deny' }
    const oldManaged = { action: 'skill.use', resource: 'legacy-deny', effect: 'deny' }
    await fs.writeFile(
      configPath,
      `{
  // keep my comment
  "$schema": "https://opencode.ai/config.json",
  "policies": [
    // user policy
    ${JSON.stringify(userPolicy)},
    ${JSON.stringify(oldManaged)}
  ],
  "instructions": ["AGENTS.md", ".writ/PROJECT.md"]
}
`,
      'utf8'
    )
    await fs.writeFile(
      path.join(projectDir, '.writ', 'config-sync.json'),
      `${JSON.stringify(
        {
          target: configPath,
          targetRelative: '.opencode/opencode.json',
          managedPolicies: [oldManaged],
          managedInstructions: ['.writ/PROJECT.md'],
          state: 'synced'
        },
        null,
        2
      )}\n`,
      'utf8'
    )

    const first = await migration.migrateProjectsForInjection()
    expect(first.errors).toEqual([])
    expect(first.migratedProjects).toBe(1)
    expect(first.cleanedPolicies).toBe(1)

    const manifest = JSON.parse(await fs.readFile(path.join(projectDir, '.writ', 'project.json'), 'utf8'))
    expect(manifest.injectionSchemaVersion).toBe(1)
    expect(manifest.activeSkillIds).toEqual(
      expect.arrayContaining(['custom-skill', 'opencode', 'report', 'browser'])
    )
    const text = await fs.readFile(configPath, 'utf8')
    expect(text).toContain('// keep my comment')
    expect(text).toContain('// user policy')
    expect(text).toContain('"user-defined"')
    expect(text).not.toContain('legacy-deny')
    expect(text).toContain('AGENTS.md')
    expect(text).toContain('.writ/PROJECT.md')
    const sidecar = JSON.parse(await fs.readFile(path.join(projectDir, '.writ', 'config-sync.json'), 'utf8'))
    expect(sidecar.managedPolicies).toEqual([])

    const state = await injection.readInjectionStateFile()
    expect(state?.projects.find((item) => item.id === 'prj_migrate')?.activeSkillIds).toEqual(
      expect.arrayContaining(['custom-skill', 'opencode', 'report', 'browser'])
    )

    const second = await migration.migrateProjectsForInjection()
    expect(second.migratedProjects).toBe(0)
    expect(second.cleanedPolicies).toBe(0)
  })
})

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

type FakeSkill = { id: string; autoinvoke?: boolean; description?: string }

function createPluginContext(locationDir: string) {
  const transforms: Array<(editor: any) => void> = []
  const promptHooks: Array<(event: any) => Promise<void> | void> = []
  const requestHooks: Record<string, (event: any) => Promise<void> | void> = {}
  const permissionHooks: Array<(event: any) => Promise<void> | void> = []
  const eventQueues: Array<{
    queue: any[]
    waiter?: (result: { value: any; done: boolean }) => void
    closed: boolean
  }> = []
  const ops: string[] = []
  let reloads = 0
  let disposes = 0
  let registrations = 0
  let hookDisposes = 0
  let appliedSkills: FakeSkill[] = []
  let lastSnapshot = JSON.stringify([])

  const editorFor = (state: FakeSkill[]) => ({
    list: () => state.map((item) => ({ ...item })),
    update: (id: string, update: (skill: any) => void) => {
      const target = state.find((item) => item.id === id)
      if (target) update(target)
    },
    remove: (id: string) => {
      const index = state.findIndex((item) => item.id === id)
      if (index >= 0) state.splice(index, 1)
    },
    add: (skill: FakeSkill) => {
      const index = state.findIndex((item) => item.id === skill.id)
      const copy = { ...skill }
      if (index >= 0) state[index] = copy
      else state.push(copy)
    }
  })

  const queueEvent = (event: { type: string }) => {
    for (const entry of eventQueues) {
      if (entry.closed) continue
      if (entry.waiter) {
        const resolve = entry.waiter
        entry.waiter = undefined
        resolve({ value: event, done: false })
      } else {
        entry.queue.push(event)
      }
    }
  }

  const recompute = () => {
    const state: FakeSkill[] = []
    for (const callback of [...transforms]) {
      try {
        callback(editorFor(state))
      } catch {}
    }
    appliedSkills = state
    const snapshot = JSON.stringify(state.map((item) => [item.id, item.autoinvoke, item.description]))
    if (snapshot !== lastSnapshot) {
      lastSnapshot = snapshot
      queueEvent({ type: 'skill.updated' })
    }
  }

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
        registrations += 1
        ops.push('register')
        recompute()
        let active = true
        return {
          dispose: async () => {
            if (!active) return
            active = false
            disposes += 1
            ops.push('dispose')
            const index = transforms.indexOf(callback)
            if (index >= 0) transforms.splice(index, 1)
            recompute()
          }
        }
      },
      reload: async () => {
        reloads += 1
        recompute()
      },
      list: async () => ({
        location: { directory: locationDir, project: { directory: locationDir, canonical: locationDir } },
        data: appliedSkills.map((item) => ({ ...item }))
      })
    },
    session: {
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        if (name === 'prompt') promptHooks.push(callback)
        else requestHooks[name] = callback
        let active = true
        return {
          dispose: async () => {
            if (!active) return
            active = false
            hookDisposes += 1
          }
        }
      }
    },
    permission: {
      hook: async (_name: string, callback: (event: any) => Promise<void> | void) => {
        permissionHooks.push(callback)
        let active = true
        return {
          dispose: async () => {
            if (!active) return
            active = false
            hookDisposes += 1
          }
        }
      }
    },
    event: {
      subscribe: (options?: { types?: string[]; signal?: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => {
          const entry: { queue: any[]; waiter?: (result: { value: any; done: boolean }) => void; closed: boolean } = {
            queue: [],
            closed: false
          }
          eventQueues.push(entry)
          const onAbort = () => {
            entry.closed = true
            const resolve = entry.waiter
            entry.waiter = undefined
            resolve?.({ value: undefined, done: true })
          }
          if (options?.signal?.aborted) onAbort()
          else options?.signal?.addEventListener('abort', onAbort, { once: true })
          return {
            next: () => {
              if (entry.queue.length > 0) return Promise.resolve({ value: entry.queue.shift(), done: false })
              if (entry.closed) return Promise.resolve({ value: undefined, done: true })
              return new Promise<{ value: any; done: boolean }>((resolve) => {
                entry.waiter = resolve
              })
            },
            return: async () => {
              onAbort()
              return { value: undefined, done: true }
            }
          }
        }
      })
    }
  }
  return {
    ctx,
    transforms,
    promptHooks,
    requestHooks,
    permissionHooks,
    ops,
    getReloads: () => reloads,
    getDisposes: () => disposes,
    getRegistrations: () => registrations,
    getHookDisposes: () => hookDisposes,
    getAppliedSkills: () => appliedSkills.map((item) => ({ ...item })),
    addConfigSkillTransform: (skills: FakeSkill[]) => {
      const callback = (editor: any) => {
        for (const skill of skills) editor.add(skill)
      }
      transforms.push(callback)
      recompute()
      return async () => {
        const index = transforms.indexOf(callback)
        if (index >= 0) transforms.splice(index, 1)
        recompute()
      }
    },
    emitSkillUpdated: () => queueEvent({ type: 'skill.updated' })
  }
}

async function settlePlugin() {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function writeInjectionState(
  projectDir: string,
  activeSkillIds: string[],
  options: { defaultSkillIds?: string[]; projectId?: string } = {}
) {
  const stateFile = injection.injectionStatePath()
  await fs.mkdir(path.dirname(stateFile), { recursive: true })
  await fs.writeFile(
    stateFile,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        revision: randomUUID(),
        updatedAt: new Date().toISOString(),
        enabled: true,
        defaultSkillIds: options.defaultSkillIds ?? ['opencode'],
        projects: [
          {
            id: options.projectId ?? 'prj_order',
            path: projectDir,
            canonicalPath: projectDir,
            injectionEnabled: true,
            activeSkillIds
          }
        ]
      },
      null,
      2
    )}\n`,
    'utf8'
  )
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
    const pluginMtimeMs = (await fs.stat(pluginPath)).mtimeMs
    const servicePid = 43210
    const serviceStartedAt = pluginMtimeMs + 5000
    let serviceState: Awaited<ReturnType<typeof opencode.getOpencodeServiceProcessInfo>> = {
      kind: 'running',
      pid: servicePid,
      startedAt: serviceStartedAt
    }
    injection.setInjectionServiceProcessResolverForTests(async () => serviceState)
    const writeMarker = async (marker: Record<string, unknown>) => {
      await fs.writeFile(injection.injectionRuntimePath(), `${JSON.stringify(marker)}\n`, 'utf8')
    }
    try {
      expect((await injection.getInjectionStatus()).restartRequired).toBe(true)
      await writeMarker({
        pluginVersion: pluginSource.INJECTION_PLUGIN_VERSION,
        processStartedAt: serviceStartedAt,
        pid: servicePid
      })
      expect((await injection.getInjectionStatus()).restartRequired).toBe(false)

      await writeMarker({
        pluginVersion: pluginSource.INJECTION_PLUGIN_VERSION,
        processStartedAt: pluginMtimeMs - 10000,
        pid: servicePid
      })
      const staleMarker = await injection.getInjectionStatus()
      expect(staleMarker.restartRequired).toBe(true)
      expect(staleMarker.restartReason).toBeTruthy()

      await writeMarker({
        pluginVersion: pluginSource.INJECTION_PLUGIN_VERSION,
        processStartedAt: serviceStartedAt,
        pid: servicePid + 1
      })
      expect((await injection.getInjectionStatus()).restartRequired).toBe(true)

      serviceState = { kind: 'unknown' }
      await writeMarker({
        pluginVersion: pluginSource.INJECTION_PLUGIN_VERSION,
        processStartedAt: serviceStartedAt,
        pid: servicePid
      })
      expect((await injection.getInjectionStatus()).restartRequired).toBe(true)

      serviceState = { kind: 'not-running' }
      expect((await injection.getInjectionStatus()).restartRequired).toBe(false)

      serviceState = { kind: 'running', pid: servicePid, startedAt: serviceStartedAt }
      await fs.rm(injection.injectionRuntimePath(), { force: true })
      await injection.clearInjectionRestartRequired()
      expect((await injection.getInjectionStatus()).restartRequired).toBe(true)
    } finally {
      injection.setInjectionServiceProcessResolverForTests(null)
    }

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

    expect(fake.transforms).toHaveLength(1)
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

    const realDigest = 'a'.repeat(64)
    const hidden = { action: 'skill', resources: ['global-a'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](hidden)
    expect(hidden.effect).toBe('deny')
    const hiddenVersion = { action: 'skill', resources: [`global-a@sha256:${realDigest}`], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](hiddenVersion)
    expect(hiddenVersion.effect).toBe('deny')
    const fakeDigest = { action: 'skill', resources: ['proj-a@sha256:abc'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](fakeDigest)
    expect(fakeDigest.effect).toBe('deny')
    const allowed = { action: 'skill', resources: ['proj-a', `proj-a@sha256:${realDigest}`], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](allowed)
    expect(allowed.effect).toBe('allow')
    const otherAction = { action: 'read', resources: ['global-a'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](otherAction)
    expect(otherAction.effect).toBe('allow')

    await cleanup()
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
    await cleanup()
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
    await settlePlugin()
    expect(fake.transforms).toHaveLength(0)
    const promptEvent = { prompt: { skills: [{ id: 'proj-a' }, { id: 'global-a' }] } }
    await fake.promptHooks[0](promptEvent)
    expect(promptEvent.prompt.skills.map((item: { id: string }) => item.id)).toEqual(['proj-a', 'global-a'])
    await fake.addConfigSkillTransform([
      { id: 'proj-a', autoinvoke: false, description: 'project' },
      { id: 'global-a', autoinvoke: false, description: 'global' }
    ])
    await settlePlugin()
    expect(fake.transforms).toHaveLength(1)
    expect(fake.getAppliedSkills()).toEqual([
      { id: 'proj-a', autoinvoke: false, description: 'project' },
      { id: 'global-a', autoinvoke: false, description: 'global' }
    ])
    const permission = { action: 'skill', resources: ['global-a'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](permission)
    expect(permission.effect).toBe('allow')
    await cleanup()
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
    const promptEvent = { prompt: { skills: [{ id: 'global-a' }] } }
    await fake.promptHooks[0](promptEvent)
    expect(fake.promptHooks).toHaveLength(1)
    expect(fake.transforms).toHaveLength(0)
    expect(promptEvent.prompt.skills.map((item: { id: string }) => item.id)).toEqual(['global-a'])
    await fake.addConfigSkillTransform([{ id: 'global-a', autoinvoke: undefined as boolean | undefined }])
    await settlePlugin()
    expect(fake.transforms).toHaveLength(1)
    expect(fake.getAppliedSkills()).toEqual([{ id: 'global-a', autoinvoke: undefined }])
    const permission = { action: 'skill', resources: ['global-a'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](permission)
    expect(permission.effect).toBe('allow')
    await cleanup()
  })

  it('preserves previous injected project state when a manifest is temporarily corrupt or missing', async () => {
    const projectDir = path.join(root, 'workspace', 'project-state-preserve')
    await writeProjectFixture(projectDir, 'prj_preserve', {
      activeSkillIds: ['preserve-a'],
      includeBuiltins: false
    })
    await configModule.updateAppConfig({ injection: { enabled: true, defaultSkillIds: ['opencode'] } })
    await injection.syncInjectionState({ force: true })
    expect(
      (await injection.readInjectionStateFile())?.projects.find((item) => item.id === 'prj_preserve')
        ?.activeSkillIds
    ).toEqual(['preserve-a'])

    await fs.writeFile(path.join(projectDir, '.writ', 'project.json'), '{broken', 'utf8')
    await injection.syncInjectionState()
    expect(
      (await injection.readInjectionStateFile())?.projects.find((item) => item.id === 'prj_preserve')
        ?.activeSkillIds
    ).toEqual(['preserve-a'])

    await fs.rm(path.join(projectDir, '.writ', 'project.json'), { force: true })
    await injection.syncInjectionState()
    expect(
      (await injection.readInjectionStateFile())?.projects.find((item) => item.id === 'prj_preserve')
        ?.activeSkillIds
    ).toEqual(['preserve-a'])
  })

  it('keeps our transform last when built-in skill transforms register after plugin setup', async () => {
    const projectDir = path.join(root, 'workspace', 'project-order-race')
    await fs.mkdir(projectDir, { recursive: true })
    await writeInjectionState(projectDir, ['proj-a'])
    const pluginFile = path.join(root, 'runtime-plugin-order-race.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-order-race`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    await settlePlugin()
    expect(fake.transforms).toHaveLength(1)

    const allSkills: FakeSkill[] = [
      { id: 'opencode', autoinvoke: true, description: 'builtin' },
      { id: 'global-a', description: 'global' },
      { id: 'proj-a', description: 'project' },
      { id: 'proj-b', description: 'project' }
    ]
    // OpenCode activates external plugins before post built-ins; simulate
    // config.skill registering after us and re-adding every discovered skill.
    await fake.addConfigSkillTransform(allSkills)
    expect(fake.getAppliedSkills().map((item) => item.id)).toEqual(['opencode', 'global-a', 'proj-a', 'proj-b'])
    // 启动/重载瞬态窗口：permission 闸门不依赖 transform 顺序，仍必须拒绝未注入技能。
    const transientPermission = {
      action: 'skill',
      resources: ['proj-b'],
      effect: 'allow' as 'allow' | 'deny'
    }
    await fake.permissionHooks[0](transientPermission)
    expect(transientPermission.effect).toBe('deny')
    const transientPrompt = {
      prompt: { skills: [{ id: 'proj-a' }, { id: 'proj-b' }, { id: 'opencode' }] }
    }
    await fake.promptHooks[0](transientPrompt)
    expect(transientPrompt.prompt.skills.map((item: { id: string }) => item.id)).toEqual(['proj-a'])
    await settlePlugin()

    expect(fake.getAppliedSkills()).toEqual([{ id: 'proj-a', autoinvoke: true, description: 'project' }])
    expect(fake.transforms).toHaveLength(2)
    expect(fake.getRegistrations()).toBe(2)
    expect(fake.getDisposes()).toBe(1)
    expect(fake.ops).toEqual(['register', 'register', 'dispose'])

    fake.emitSkillUpdated()
    await settlePlugin()
    expect(fake.getRegistrations()).toBe(2)
    expect(fake.getDisposes()).toBe(1)
    expect(fake.getAppliedSkills()).toEqual([{ id: 'proj-a', autoinvoke: true, description: 'project' }])

    const promptEvent = { prompt: { skills: [{ id: 'proj-a' }, { id: 'proj-b' }, { id: 'opencode' }] } }
    await fake.promptHooks[0](promptEvent)
    expect(promptEvent.prompt.skills.map((item: { id: string }) => item.id)).toEqual(['proj-a'])
    expect(fake.getRegistrations()).toBe(2)
    await cleanup()
  })

  it('registers after built-in transforms that already exist without redundant moves', async () => {
    const projectDir = path.join(root, 'workspace', 'project-builtins-first')
    await fs.mkdir(projectDir, { recursive: true })
    await writeInjectionState(projectDir, ['proj-a'])
    const pluginFile = path.join(root, 'runtime-plugin-builtins-first.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-builtins-first`)
    const fake = createPluginContext(projectDir)
    await fake.addConfigSkillTransform([
      { id: 'opencode', autoinvoke: true, description: 'builtin' },
      { id: 'global-a', description: 'global' },
      { id: 'proj-a', description: 'project' },
      { id: 'proj-b', description: 'project' }
    ])
    const cleanup = await mod.default.setup(fake.ctx)
    await settlePlugin()
    expect(fake.transforms).toHaveLength(2)
    expect(fake.getRegistrations()).toBe(1)
    expect(fake.getDisposes()).toBe(0)
    expect(fake.getAppliedSkills()).toEqual([{ id: 'proj-a', autoinvoke: true, description: 'project' }])
    await cleanup()
  })

  it('moves the transform again when another built-in registers after it', async () => {
    const projectDir = path.join(root, 'workspace', 'project-late-builtin')
    await fs.mkdir(projectDir, { recursive: true })
    await writeInjectionState(projectDir, ['proj-a'])
    const pluginFile = path.join(root, 'runtime-plugin-late-builtin.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-late-builtin`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    await settlePlugin()
    const allSkills: FakeSkill[] = [
      { id: 'opencode', autoinvoke: true, description: 'builtin' },
      { id: 'global-a', description: 'global' },
      { id: 'proj-a', description: 'project' },
      { id: 'proj-b', description: 'project' }
    ]
    await fake.addConfigSkillTransform(allSkills)
    await settlePlugin()
    expect(fake.getAppliedSkills().map((item) => item.id)).toEqual(['proj-a'])

    await fake.addConfigSkillTransform(allSkills)
    expect(fake.getAppliedSkills().map((item) => item.id)).toContain('proj-b')
    await settlePlugin()
    expect(fake.getAppliedSkills()).toEqual([{ id: 'proj-a', autoinvoke: true, description: 'project' }])
    expect(fake.getRegistrations()).toBe(3)
    expect(fake.getDisposes()).toBe(2)
    await cleanup()
  })

  it('applies state file changes and keeps the transform last after the boot race', async () => {
    const projectDir = path.join(root, 'workspace', 'project-state-reload-race')
    await fs.mkdir(projectDir, { recursive: true })
    await writeInjectionState(projectDir, ['proj-a'])
    const pluginFile = path.join(root, 'runtime-plugin-state-reload-race.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-state-reload-race`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    await settlePlugin()
    await fake.addConfigSkillTransform([
      { id: 'opencode', autoinvoke: true, description: 'builtin' },
      { id: 'global-a', description: 'global' },
      { id: 'proj-a', description: 'project' },
      { id: 'proj-b', description: 'project' }
    ])
    await settlePlugin()
    expect(fake.getAppliedSkills().map((item) => item.id)).toEqual(['proj-a'])

    await writeInjectionState(projectDir, ['proj-b'])
    let applied = fake.getAppliedSkills()
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      applied = fake.getAppliedSkills()
      if (applied.length === 1 && applied[0].id === 'proj-b' && applied[0].autoinvoke === true) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(applied).toEqual([{ id: 'proj-b', autoinvoke: true, description: 'project' }])
    expect(fake.transforms).toHaveLength(2)
    expect(fake.getRegistrations()).toBe(3)
    expect(fake.getDisposes()).toBe(2)
    await cleanup()
  })

  it('fails-open back to the full registry when a valid state becomes corrupt or disabled', async () => {
    const projectDir = path.join(root, 'workspace', 'project-failopen-transition')
    await fs.mkdir(projectDir, { recursive: true })
    await writeInjectionState(projectDir, ['proj-a'])
    const pluginFile = path.join(root, 'runtime-plugin-failopen-transition.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-failopen-transition`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    await settlePlugin()
    const allSkills: FakeSkill[] = [
      { id: 'opencode', autoinvoke: true, description: 'builtin' },
      { id: 'global-a', description: 'global' },
      { id: 'proj-a', description: 'project' }
    ]
    await fake.addConfigSkillTransform(allSkills)
    await settlePlugin()
    expect(fake.getAppliedSkills()).toEqual([{ id: 'proj-a', autoinvoke: true, description: 'project' }])

    await fs.writeFile(injection.injectionStatePath(), '{broken', 'utf8')
    const deadline = Date.now() + 5000
    let applied = fake.getAppliedSkills()
    while (Date.now() < deadline) {
      applied = fake.getAppliedSkills()
      if (applied.length === 3) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(applied.map((item) => item.id)).toEqual(['opencode', 'global-a', 'proj-a'])
    expect(fake.getDisposes()).toBe(2)

    const validDisabled = {
      schemaVersion: 1,
      revision: 'disabled',
      updatedAt: new Date().toISOString(),
      enabled: false,
      defaultSkillIds: ['opencode'],
      projects: []
    }
    await fs.writeFile(injection.injectionStatePath(), `${JSON.stringify(validDisabled)}\n`, 'utf8')
    await new Promise((resolve) => setTimeout(resolve, 900))
    expect(fake.getAppliedSkills().map((item) => item.id)).toEqual(['opencode', 'global-a', 'proj-a'])
    await cleanup()
  })

  it('fails-open from a valid state when disabled or missing (not only after corruption)', async () => {
    const projectDir = path.join(root, 'workspace', 'project-valid-transition')
    await fs.mkdir(projectDir, { recursive: true })
    await writeInjectionState(projectDir, ['proj-a'])
    const pluginFile = path.join(root, 'runtime-plugin-valid-transition.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-valid-transition`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    await settlePlugin()
    const allSkills: FakeSkill[] = [
      { id: 'opencode', autoinvoke: true, description: 'builtin' },
      { id: 'global-a', description: 'global' },
      { id: 'proj-a', description: 'project' }
    ]
    await fake.addConfigSkillTransform(allSkills)
    await settlePlugin()
    expect(fake.getAppliedSkills().map((item) => item.id)).toEqual(['proj-a'])

    const waitApplied = async (ids: string[]): Promise<void> => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        if (JSON.stringify(fake.getAppliedSkills().map((item) => item.id)) === JSON.stringify(ids)) return
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      throw new Error(`等待状态失败：${fake.getAppliedSkills().map((item) => item.id).join(',')}`)
    }

    const validDisabled = {
      schemaVersion: 1,
      revision: 'disabled-from-valid',
      updatedAt: new Date().toISOString(),
      enabled: false,
      defaultSkillIds: ['opencode'],
      projects: []
    }
    await fs.writeFile(injection.injectionStatePath(), `${JSON.stringify(validDisabled)}\n`, 'utf8')
    await waitApplied(['opencode', 'global-a', 'proj-a'])
    expect(fake.getDisposes()).toBeGreaterThanOrEqual(1)

    await writeInjectionState(projectDir, ['proj-a'])
    await waitApplied(['proj-a'])

    const disposedBeforeMissing = fake.getDisposes()
    await fs.rm(injection.injectionStatePath(), { force: true })
    await waitApplied(['opencode', 'global-a', 'proj-a'])
    expect(fake.getDisposes()).toBeGreaterThan(disposedBeforeMissing)
    await cleanup()
  })

  it('does not exempt a real project when the probe path is a junction to that project', async () => {
    const projectDir = path.join(root, 'workspace', 'project-probe-junction')
    await fs.mkdir(projectDir, { recursive: true })
    const probe = injection.injectionCatalogProbePath()
    await fs.rm(probe, { recursive: true, force: true })
    await fs.mkdir(path.dirname(probe), { recursive: true })
    await fs.symlink(projectDir, probe, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      await writeInjectionState(projectDir, ['proj-a'])
      const pluginFile = path.join(root, 'runtime-plugin-probe-junction.mjs')
      await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
      const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-probe-junction`)
      const fake = createPluginContext(projectDir)
      const cleanup = await mod.default.setup(fake.ctx)
      await settlePlugin()
      await fake.addConfigSkillTransform([
        { id: 'opencode', autoinvoke: true, description: 'builtin' },
        { id: 'proj-a', description: 'project' },
        { id: 'proj-b', description: 'other' }
      ])
      await settlePlugin()
      expect(fake.getAppliedSkills()).toEqual([{ id: 'proj-a', autoinvoke: true, description: 'project' }])
      await cleanup()
    } finally {
      try {
        await fs.unlink(probe)
      } catch {
        await fs.rm(probe, { recursive: true, force: true })
      }
    }
  })

  it('treats a structurally malformed state file as fail-open instead of an empty allowlist', async () => {
    const projectDir = path.join(root, 'workspace', 'project-malformed-state')
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(
      injection.injectionStatePath(),
      `${JSON.stringify({
        schemaVersion: 1,
        revision: 'malformed',
        updatedAt: new Date().toISOString(),
        enabled: true,
        defaultSkillIds: ['opencode'],
        projects: [
          {
            id: 'prj_malformed',
            path: projectDir,
            canonicalPath: projectDir,
            injectionEnabled: 'yes',
            activeSkillIds: 'proj-a'
          }
        ]
      })}\n`,
      'utf8'
    )
    const pluginFile = path.join(root, 'runtime-plugin-malformed.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-malformed`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    await fake.addConfigSkillTransform([
      { id: 'proj-a', autoinvoke: false, description: 'project' },
      { id: 'global-a', description: 'global' }
    ])
    await settlePlugin()
    expect(fake.transforms).toHaveLength(1)
    expect(fake.getRegistrations()).toBe(0)
    expect(fake.getAppliedSkills().map((item) => item.id)).toEqual(['proj-a', 'global-a'])
    await cleanup()
  })

  it('only exempts the catalog probe directory itself, not projects nested under it', async () => {
    const probeRoot = injection.injectionCatalogProbePath()
    const projectDir = path.join(probeRoot, 'nested-project')
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(
      injection.injectionStatePath(),
      `${JSON.stringify({
        schemaVersion: 1,
        revision: 'probe-child',
        updatedAt: new Date().toISOString(),
        enabled: true,
        defaultSkillIds: ['opencode'],
        projects: [
          {
            id: 'prj_probe_child',
            path: projectDir,
            canonicalPath: projectDir,
            injectionEnabled: true,
            activeSkillIds: ['proj-a']
          }
        ]
      })}\n`,
      'utf8'
    )
    const pluginFile = path.join(root, 'runtime-plugin-probe-child.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-probe-child`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    await fake.addConfigSkillTransform([
      { id: 'opencode', autoinvoke: true, description: 'builtin' },
      { id: 'proj-a', description: 'project' },
      { id: 'proj-b', description: 'other' }
    ])
    await settlePlugin()
    expect(fake.getAppliedSkills()).toEqual([{ id: 'proj-a', autoinvoke: true, description: 'project' }])
    await cleanup()
  })

  it('cleanup idempotently disposes transform and hook handles and stops late hook effects', async () => {
    const projectDir = path.join(root, 'workspace', 'project-cleanup-dispose')
    await fs.mkdir(projectDir, { recursive: true })
    await writeInjectionState(projectDir, ['proj-a'])
    const pluginFile = path.join(root, 'runtime-plugin-cleanup.mjs')
    await fs.writeFile(pluginFile, pluginSource.INJECTION_PLUGIN_SOURCE, 'utf8')
    const mod = await import(`${pathToFileURL(pluginFile).href}?t=${Date.now()}-cleanup`)
    const fake = createPluginContext(projectDir)
    const cleanup = await mod.default.setup(fake.ctx)
    await settlePlugin()
    expect(fake.getHookDisposes()).toBe(0)
    expect(fake.getDisposes()).toBe(0)
    await cleanup()
    expect(fake.getHookDisposes()).toBe(5)
    expect(fake.getDisposes()).toBe(1)
    expect(fake.transforms).toHaveLength(0)
    await cleanup()
    expect(fake.getHookDisposes()).toBe(5)
    expect(fake.getDisposes()).toBe(1)
    const permission = { action: 'skill', resources: ['global-a'], effect: 'allow' as 'allow' | 'deny' }
    await fake.permissionHooks[0](permission)
    expect(permission.effect).toBe('allow')
    const promptEvent = { prompt: { skills: [{ id: 'global-a' }] } }
    await fake.promptHooks[0](promptEvent)
    expect(promptEvent.prompt.skills).toEqual([{ id: 'global-a' }])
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

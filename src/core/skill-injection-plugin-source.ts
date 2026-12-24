export { INJECTION_PLUGIN_ID, INJECTION_PLUGIN_FILENAME } from '../shared/injection.js'
export const INJECTION_STATE_FILENAME = 'opencode-injection.json'
export const INJECTION_RUNTIME_FILENAME = 'opencode-injection-runtime.json'
export const INJECTION_STATE_SCHEMA_VERSION = 1
export const INJECTION_PLUGIN_VERSION = '0.8.0'
export const INJECTION_CATALOG_PROBE_DIRNAME = 'injection-catalog-probe'

export const INJECTION_PLUGIN_SOURCE = String.raw`// Winged Writ (羽书) OpenCode skill injection plugin.
// Managed by 羽书; edits are overwritten when 羽书 repairs the plugin.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PLUGIN_ID = 'winged-writ.injection'
const PLUGIN_VERSION = '0.8.0'
const SCHEMA_VERSION = 1
const STATE_FILE = 'opencode-injection.json'
const RUNTIME_FILE = 'opencode-injection-runtime.json'
const CATALOG_PROBE_DIR = 'injection-catalog-probe'
const POLL_INTERVAL_MS = 700

function statePath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  const dataDir = process.env.WRIT_HOME || path.join(appData, '羽书')
  return path.join(dataDir, STATE_FILE)
}

function invalidState() {
  return { valid: false, enabled: false, defaultSkillIds: [], projects: [], projectRoots: [] }
}

// Keep this validation in sync with the host InjectionStateSchema so malformed
// files fail-open (disabled, no filtering) instead of becoming an empty allowlist.
function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return invalidState()
  if (raw.schemaVersion !== SCHEMA_VERSION) return invalidState()
  if (typeof raw.revision !== 'string' || typeof raw.updatedAt !== 'string') return invalidState()
  if (typeof raw.enabled !== 'boolean') return invalidState()
  if (!Array.isArray(raw.defaultSkillIds)) return invalidState()
  if (!raw.defaultSkillIds.every((id) => typeof id === 'string')) return invalidState()
  if (!Array.isArray(raw.projects)) return invalidState()
  const projects = []
  for (const item of raw.projects) {
    if (!item || typeof item !== 'object') return invalidState()
    if (typeof item.id !== 'string') return invalidState()
    if (typeof item.path !== 'string' || !item.path) return invalidState()
    if (typeof item.canonicalPath !== 'string' || !item.canonicalPath) return invalidState()
    if (typeof item.injectionEnabled !== 'boolean') return invalidState()
    if (!Array.isArray(item.activeSkillIds)) return invalidState()
    if (!item.activeSkillIds.every((id) => typeof id === 'string')) return invalidState()
    projects.push({
      id: item.id,
      path: item.path,
      canonicalPath: item.canonicalPath,
      injectionEnabled: item.injectionEnabled,
      activeSkillIds: item.activeSkillIds.slice()
    })
  }
  const state = {
    valid: true,
    enabled: raw.enabled,
    defaultSkillIds: raw.defaultSkillIds.slice(),
    projects
  }
  const projectRoots = []
  for (const project of projects) {
    if (!project.injectionEnabled) continue
    for (const rawRoot of [project.canonicalPath, project.path]) {
      const root = canonical(rawRoot)
      if (root && !projectRoots.some((entry) => entry.project === project && entry.root === root)) {
        projectRoots.push({ project, root })
      }
    }
  }
  Object.defineProperty(state, 'projectRoots', {
    value: projectRoots,
    enumerable: false,
    configurable: true
  })
  return state
}

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return normalizeState(parsed)
  } catch {
    return invalidState()
  }
}

function canonical(value) {
  if (!value || typeof value !== 'string') return ''
  let resolved
  try {
    resolved = path.resolve(value)
  } catch {
    return ''
  }
  try {
    const fn = fs.realpathSync.native || fs.realpathSync
    resolved = fn(resolved)
  } catch {}
  if (process.platform === 'win32') {
    resolved = resolved.toLowerCase()
    if (/^[a-z]:\\?$/.test(resolved)) return resolved.replace(/\\?$/, '\\')
    return resolved.replace(/[\\/]+$/, '')
  }
  return resolved.replace(/\/+$/, '') || '/'
}

function isInside(candidate, root) {
  if (!candidate || !root) return false
  if (candidate === root) return true
  const separator = process.platform === 'win32' ? '\\' : '/'
  if (root.endsWith(separator)) return candidate.startsWith(root)
  return candidate.startsWith(root + separator)
}

function lexicalPath(value) {
  if (!value || typeof value !== 'string') return ''
  let resolved
  try {
    resolved = path.resolve(value)
  } catch {
    return ''
  }
  if (process.platform === 'win32') {
    resolved = resolved.toLowerCase()
    if (/^[a-z]:\\?$/.test(resolved)) return resolved.replace(/\\?$/, '\\')
    return resolved.replace(/[\\/]+$/, '')
  }
  return resolved.replace(/\/+$/, '') || '/'
}

function allowedForLocation(state, location, catalogProbeRaw) {
  if (!state || state.valid !== true || state.enabled !== true) return null
  const rawCandidates = [
    location && location.directory,
    location && location.project && location.project.directory,
    location && location.project && location.project.canonical
  ]
  // 探测目录只按词法路径等值豁免目录本身；不能因 probe 被替换为指向真实项目的链接而豁免该项目。
  const probeLexical = lexicalPath(catalogProbeRaw)
  if (probeLexical && rawCandidates.some((value) => lexicalPath(value) === probeLexical)) return null
  const candidates = []
  for (const value of rawCandidates) {
    const normalized = canonical(value)
    if (normalized && !candidates.includes(normalized)) candidates.push(normalized)
  }
  let matched
  let matchedLength = -1
  const roots = Array.isArray(state.projectRoots) ? state.projectRoots : []
  for (const entry of roots) {
    if (!entry || !entry.project || !entry.root) continue
    if (entry.project.injectionEnabled === false) continue
    for (const candidate of candidates) {
      if (isInside(candidate, entry.root) && entry.root.length > matchedLength) {
        matched = entry.project
        matchedLength = entry.root.length
      }
    }
  }
  const ids = matched ? matched.activeSkillIds : state.defaultSkillIds
  return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [])
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const file = statePath()
    const catalogProbeRaw = path.join(path.dirname(file), CATALOG_PROBE_DIR)
    try {
      const runtimeFile = path.join(path.dirname(file), RUNTIME_FILE)
      fs.mkdirSync(path.dirname(runtimeFile), { recursive: true })
      const processStartedAt = Date.now() - Math.floor(process.uptime() * 1000)
      const runtime = {
        pluginVersion: PLUGIN_VERSION,
        loadedAt: new Date().toISOString(),
        processStartedAt,
        pid: process.pid,
        instanceId: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
      }
      const tmp = runtimeFile + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(runtime, null, 2) + '\n')
      try {
        fs.renameSync(tmp, runtimeFile)
      } catch (error) {
        try {
          fs.rmSync(tmp, { force: true })
        } catch {}
        throw error
      }
    } catch {}
    let state = readState(file)
    let lastSignature = JSON.stringify(state) + '|' + JSON.stringify(state.projectRoots || [])
    let cleaned = false
    let transformHandle
    const hookHandles = []
    let transformChain = Promise.resolve()
    const controller = new AbortController()

    function logError(label, error) {
      console.error('[winged-writ.injection] ' + label, error)
    }

    function resourceId(value) {
      const text = String(value || '')
      const match = /^(.*)@sha256:[0-9a-f]{64}$/.exec(text)
      return match ? match[1] : text
    }

    function applyAllowed(editor, allowed) {
      const skills = Array.from(editor.list())
      const canRemove = typeof editor.remove === 'function'
      for (const skill of skills) {
        try {
          if (allowed.has(skill.id)) {
            editor.update(skill.id, (draft) => {
              draft.autoinvoke = true
            })
          } else if (canRemove) {
            try {
              editor.remove(skill.id)
            } catch {
              try {
                editor.update(skill.id, (draft) => {
                  draft.autoinvoke = false
                })
              } catch {}
            }
          } else {
            editor.update(skill.id, (draft) => {
              draft.autoinvoke = false
            })
          }
        } catch {}
      }
    }

    function registerTransform() {
      return ctx.skill.transform((editor) => {
        if (cleaned) return
        try {
          const allowed = allowedForLocation(state, ctx.location, catalogProbeRaw)
          if (allowed === null) return
          applyAllowed(editor, allowed)
        } catch (error) {
          logError('transform failed', error)
        }
      })
    }

    async function transformIsEffective(allowed) {
      if (!ctx.skill || typeof ctx.skill.list !== 'function') return false
      try {
        const result = await ctx.skill.list()
        const skills = Array.isArray(result)
          ? result
          : result && Array.isArray(result.data)
            ? result.data
            : null
        if (!skills) return false
        for (const skill of skills) {
          if (!skill || typeof skill.id !== 'string') continue
          if (!allowed.has(skill.id)) return false
          if (skill.autoinvoke !== true) return false
        }
        return true
      } catch {
        return false
      }
    }

    async function disposeHandle(handle) {
      if (!handle || typeof handle.dispose !== 'function') return
      try {
        await handle.dispose()
      } catch (error) {
        logError('transform dispose failed', error)
      }
    }

    async function applyTransformPosition(force) {
      if (cleaned) return
      const allowed = allowedForLocation(state, ctx.location, catalogProbeRaw)
      if (allowed === null) {
        // 有效状态 -> 缺失/损坏/版本不符/关闭注入：撤销旧 transform，让宿主重载后 fail-open。
        if (!transformHandle) return
        const previous = transformHandle
        transformHandle = undefined
        await disposeHandle(previous)
        return
      }
      if (!ctx.skill || typeof ctx.skill.transform !== 'function') return
      if (!force && transformHandle && (await transformIsEffective(allowed))) return
      if (cleaned) return
      const handle = await registerTransform()
      if (cleaned) {
        await disposeHandle(handle)
        return
      }
      const previous = transformHandle
      transformHandle = handle
      if (previous) await disposeHandle(previous)
    }

    function ensureTransformLast(force) {
      const run = () =>
        applyTransformPosition(force === true).catch((error) => {
          logError('transform sync failed', error)
        })
      transformChain = transformChain.then(run, run)
      return transformChain
    }

    function refreshState() {
      if (cleaned) return Promise.resolve()
      const next = readState(file)
      const signature = JSON.stringify(next) + '|' + JSON.stringify(next.projectRoots || [])
      if (signature === lastSignature) return transformChain
      lastSignature = signature
      state = next
      return ensureTransformLast(true)
    }

    // Subscribe before any await so the plugin cannot miss skill.updated
    // events emitted by built-in transforms (config.compatibility /
    // config.skill / config.policy) during OpenCode plugin activation.
    if (ctx.event && typeof ctx.event.subscribe === 'function') {
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ['skill.updated'],
            signal: controller.signal
          })) {
            if (cleaned) break
            if (event && event.type === 'skill.updated') await ensureTransformLast(false)
          }
        } catch (error) {
          if (!controller.signal.aborted && !cleaned) logError('event subscription failed', error)
        }
      })()
    }

    const onStateStat = () => {
      void refreshState()
    }

    try {
      fs.watchFile(file, { persistent: false, interval: POLL_INTERVAL_MS }, onStateStat)
    } catch (error) {
      logError('state watch failed', error)
    }

    if (ctx.session && typeof ctx.session.hook === 'function') {
      try {
        const promptHandle = await ctx.session.hook('prompt', async (event) => {
          if (cleaned) return
          try {
            await ensureTransformLast(false)
            const allowed = allowedForLocation(state, ctx.location, catalogProbeRaw)
            if (allowed === null) return
            if (event && event.prompt && Array.isArray(event.prompt.skills)) {
              event.prompt.skills = event.prompt.skills.filter((item) => {
                if (!item) return false
                const id = typeof item === 'string' ? item : item.id
                return typeof id === 'string' && (allowed.has(id) || allowed.has(resourceId(id)))
              })
            }
          } catch (error) {
            logError('prompt hook failed', error)
          }
        })
        if (promptHandle) hookHandles.push(promptHandle)
      } catch (error) {
        logError('prompt hook registration failed', error)
      }
      for (const hookName of ['context', 'compaction', 'generate']) {
        try {
          const handle = await ctx.session.hook(hookName, async () => {
            if (cleaned) return
            try {
              await ensureTransformLast(false)
            } catch (error) {
              logError('request hook failed', error)
            }
          })
          if (handle) hookHandles.push(handle)
        } catch (error) {
          logError('request hook registration failed', error)
        }
      }
    }

    if (ctx.permission && typeof ctx.permission.hook === 'function') {
      try {
        const evaluateHandle = await ctx.permission.hook('evaluate', (event) => {
          if (cleaned) return
          try {
            if (!event || event.action !== 'skill') return
            void ensureTransformLast(false)
            const allowed = allowedForLocation(state, ctx.location, catalogProbeRaw)
            if (allowed === null) return
            const resources = Array.isArray(event.resources) ? event.resources : []
            if (!resources.length) return
            const hidden = resources.some((resource) => {
              const id = resourceId(resource)
              return !allowed.has(String(resource)) && !allowed.has(id)
            })
            if (hidden) {
              event.effect = 'deny'
              event.message = '该技能未注入当前项目'
            }
          } catch (error) {
            logError('permission hook failed', error)
          }
        })
        if (evaluateHandle) hookHandles.push(evaluateHandle)
      } catch (error) {
        logError('permission hook registration failed', error)
      }
    }

    // Register an initial transform as a fallback. If built-in transforms are
    // registered after ours, their skill.updated events move ours to the end.
    await ensureTransformLast(false)

    return async () => {
      if (cleaned) return
      cleaned = true
      try {
        controller.abort()
      } catch {}
      try {
        fs.unwatchFile(file, onStateStat)
      } catch {}
      const handles = hookHandles.splice(0, hookHandles.length)
      for (const handle of handles) {
        try {
          if (handle && typeof handle.dispose === 'function') await handle.dispose()
        } catch {}
      }
      const previous = transformHandle
      transformHandle = undefined
      await disposeHandle(previous)
    }
  }
}
`

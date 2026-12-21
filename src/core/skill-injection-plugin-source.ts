export const INJECTION_PLUGIN_ID = 'winged-writ.injection'
export const INJECTION_PLUGIN_FILENAME = 'winged-writ-injection.js'
export const INJECTION_STATE_FILENAME = 'opencode-injection.json'
export const INJECTION_RUNTIME_FILENAME = 'opencode-injection-runtime.json'
export const INJECTION_STATE_SCHEMA_VERSION = 1
export const INJECTION_PLUGIN_VERSION = '0.7.2'
export const INJECTION_CATALOG_PROBE_DIRNAME = 'injection-catalog-probe'

export const INJECTION_PLUGIN_SOURCE = String.raw`// Winged Writ (羽书) OpenCode skill injection plugin.
// Managed by 羽书; edits are overwritten when 羽书 repairs the plugin.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PLUGIN_ID = 'winged-writ.injection'
const PLUGIN_VERSION = '0.7.2'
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

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== SCHEMA_VERSION) {
    return { enabled: false, defaultSkillIds: [], projects: [] }
  }
  if (raw.enabled !== true) return { enabled: false, defaultSkillIds: [], projects: [] }
  const defaultSkillIds = Array.isArray(raw.defaultSkillIds)
    ? raw.defaultSkillIds.filter((item) => typeof item === 'string')
    : []
  const projects = Array.isArray(raw.projects)
    ? raw.projects
        .filter((item) => item && typeof item === 'object' && typeof item.path === 'string')
        .map((item) => ({
          id: typeof item.id === 'string' ? item.id : '',
          path: item.path,
          canonicalPath: typeof item.canonicalPath === 'string' ? item.canonicalPath : item.path,
          injectionEnabled: item.injectionEnabled !== false,
          activeSkillIds: Array.isArray(item.activeSkillIds)
            ? item.activeSkillIds.filter((id) => typeof id === 'string')
            : []
        }))
    : []
  return { enabled: true, defaultSkillIds, projects }
}

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return normalizeState(parsed)
  } catch {
    return { enabled: false, defaultSkillIds: [], projects: [] }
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

function allowedForLocation(state, location, catalogProbe) {
  if (!state || state.enabled !== true) return null
  const rawCandidates = [
    location && location.directory,
    location && location.project && location.project.directory,
    location && location.project && location.project.canonical
  ]
  const candidates = []
  for (const value of rawCandidates) {
    const normalized = canonical(value)
    if (normalized && !candidates.includes(normalized)) candidates.push(normalized)
  }
  if (catalogProbe && candidates.some((candidate) => isInside(candidate, catalogProbe))) return null
  let matched
  let matchedLength = -1
  for (const project of state.projects) {
    if (!project || project.injectionEnabled === false) continue
    for (const rawRoot of [project.canonicalPath, project.path]) {
      const root = canonical(rawRoot)
      if (!root) continue
      for (const candidate of candidates) {
        if (isInside(candidate, root) && root.length > matchedLength) {
          matched = project
          matchedLength = root.length
        }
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
    const catalogProbe = canonical(path.join(path.dirname(file), CATALOG_PROBE_DIR))
    try {
      const runtimeFile = path.join(path.dirname(file), RUNTIME_FILE)
      fs.mkdirSync(path.dirname(runtimeFile), { recursive: true })
      const processStartedAt = Date.now() - Math.floor(process.uptime() * 1000)
      fs.writeFileSync(
        runtimeFile,
        JSON.stringify(
          { pluginVersion: PLUGIN_VERSION, loadedAt: new Date().toISOString(), processStartedAt, pid: process.pid },
          null,
          2
        ) + '\n'
      )
    } catch {}
    let state = readState(file)
    let lastSignature = JSON.stringify(state)
    let cleaned = false
    let transformHandle
    let transformChain = Promise.resolve()
    const controller = new AbortController()

    function logError(label, error) {
      console.error('[winged-writ.injection] ' + label, error)
    }

    function resourceId(value) {
      const text = String(value || '')
      const marker = text.indexOf('@sha256:')
      return marker > 0 ? text.slice(0, marker) : text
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
        try {
          const allowed = allowedForLocation(state, ctx.location, catalogProbe)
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
        const skills = await ctx.skill.list()
        if (!Array.isArray(skills)) return false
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

    async function applyTransformPosition(force) {
      if (cleaned) return
      if (!ctx.skill || typeof ctx.skill.transform !== 'function') return
      const allowed = allowedForLocation(state, ctx.location, catalogProbe)
      if (allowed === null) return
      if (!force && transformHandle && (await transformIsEffective(allowed))) return
      if (cleaned) return
      const handle = await registerTransform()
      if (cleaned) {
        try {
          if (handle && typeof handle.dispose === 'function') await handle.dispose()
        } catch {}
        return
      }
      const previous = transformHandle
      transformHandle = handle
      if (previous && typeof previous.dispose === 'function') {
        try {
          await previous.dispose()
        } catch (error) {
          logError('transform dispose failed', error)
        }
      }
      if (ctx.skill && typeof ctx.skill.reload === 'function') {
        try {
          await ctx.skill.reload()
        } catch (error) {
          logError('skill reload failed', error)
        }
      }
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
      const signature = JSON.stringify(next)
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
            if (event && event.type === 'skill.updated') await ensureTransformLast(false)
          }
        } catch (error) {
          if (!controller.signal.aborted) logError('event subscription failed', error)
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
        await ctx.session.hook('prompt', async (event) => {
          try {
            await ensureTransformLast(false)
            const allowed = allowedForLocation(state, ctx.location, catalogProbe)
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
      } catch (error) {
        logError('prompt hook registration failed', error)
      }
      for (const hookName of ['context', 'compaction', 'generate']) {
        try {
          await ctx.session.hook(hookName, async () => {
            try {
              await ensureTransformLast(false)
            } catch (error) {
              logError('request hook failed', error)
            }
          })
        } catch (error) {
          logError('request hook registration failed', error)
        }
      }
    }

    if (ctx.permission && typeof ctx.permission.hook === 'function') {
      try {
        await ctx.permission.hook('evaluate', (event) => {
          try {
            void ensureTransformLast(false)
            if (!event || event.action !== 'skill') return
            const allowed = allowedForLocation(state, ctx.location, catalogProbe)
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
      } catch (error) {
        logError('permission hook registration failed', error)
      }
    }

    // Register an initial transform as a fallback. If built-in transforms are
    // registered after ours, their skill.updated events move ours to the end.
    await ensureTransformLast(false)

    return () => {
      cleaned = true
      try {
        controller.abort()
      } catch {}
      try {
        fs.unwatchFile(file, onStateStat)
      } catch {}
    }
  }
}
`

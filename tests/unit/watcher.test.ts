import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

const root = path.join(os.tmpdir(), `writ-watcher-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.HOME = path.join(root, 'home')
process.env.USERPROFILE = path.join(root, 'home')

const watcher = await import('../../src/main/watcher')
const { updateAppConfig } = await import('../../src/core/config')
const { importProject } = await import('../../src/core/projects')

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, stepMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(stepMs)
  }
  throw new Error('waitFor 超时')
}

let xdgOpencodeDir: string
let claudeSkillsDir: string
let agentsSkillsDir: string

beforeAll(async () => {
  await fs.mkdir(path.join(root, 'home'), { recursive: true })
  xdgOpencodeDir = path.join(root, 'xdg', 'opencode')
  await fs.mkdir(xdgOpencodeDir, { recursive: true })
  claudeSkillsDir = path.join(root, 'home', '.claude', 'skills')
  agentsSkillsDir = path.join(root, 'home', '.agents', 'skills')
  await delay(0)
})

afterEach(async () => {
  await watcher.stopWatcher()
  await updateAppConfig({ scanner: { extraSources: [] } }).catch(() => undefined)
})

afterAll(async () => {
  await watcher.stopWatcher().catch(() => undefined)
  const db = await import('../../src/core/db')
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true }).catch(() => undefined)
})

describe('watcher targets and ignore rules', () => {
  it('collects missing global, project-compatible and extra sources and ignores only relative segments', async () => {
    const targets = await watcher.collectWatchTargets()
    expect(targets).toContain(path.join(xdgOpencodeDir, 'skills'))
    expect(targets).toContain(claudeSkillsDir)
    expect(targets).toContain(agentsSkillsDir)

    const projectDir = path.join(root, 'workspace', 'out', 'dist', 'project')
    await fs.mkdir(projectDir, { recursive: true })
    await importProject({ path: projectDir, projectType: 'real' })
    const projectTargets = await watcher.collectWatchTargets()
    for (const relative of ['.writ', '.skilldeck', '.opencode', '.claude', '.agents']) {
      expect(projectTargets).toContain(path.join(projectDir, relative))
    }

    const projectRoot = path.join(projectDir, '.writ')
    expect(watcher.isIgnoredWatchPath(path.join(projectDir, '.writ', 'project.json'), [projectRoot])).toBe(false)
    // 项目路径包含 out/dist 段不影响受监根；只有相对受监根内的忽略段才被忽略。
    expect(watcher.isIgnoredWatchPath(path.join(projectRoot, 'out', 'x.txt'), [projectRoot])).toBe(true)
    expect(watcher.isIgnoredWatchPath(path.join(projectRoot, 'node_modules', 'pkg', 'index.js'), [projectRoot])).toBe(true)
    expect(watcher.isIgnoredWatchPath(projectDir, [projectRoot])).toBe(false)
    expect(watcher.isIgnoredWatchPath(path.join(projectDir, '.claude', 'settings.json'), [projectRoot])).toBe(true)
  })
})

describe('watcher lifecycle', () => {
  it('notifies when a previously missing global source directory is created', async () => {
    let calls = 0
    await watcher.startWatcher(() => {
      calls += 1
    })
    await waitFor(() => watcher.getWatcherStatus().active)
    expect(watcher.getWatcherStatus().suspended).toBe(false)
    await delay(400)

    // .claude/skills 在启动时不存在，由 chokidar 从最近存在的祖先按目标等待。
    await fs.mkdir(path.join(claudeSkillsDir, 'demo'), { recursive: true })
    await fs.writeFile(path.join(claudeSkillsDir, 'demo', 'SKILL.md'), '---\nname: demo\n---\nhi', 'utf8')
    await waitFor(() => calls > 0, 6000)

    const before = calls
    await delay(500)
    await fs.mkdir(path.join(xdgOpencodeDir, 'skills', 'new-skill'), { recursive: true })
    await fs.writeFile(path.join(xdgOpencodeDir, 'skills', 'new-skill', 'SKILL.md'), 'hello', 'utf8')
    await waitFor(() => calls > before, 6000)
  })

  it('refreshes watcher after scanner.extraSources changes and observes the new missing source', async () => {
    const extraRoot = path.join(root, 'extra-workspace')
    const extraSource = path.join(extraRoot, 'skills')
    await fs.mkdir(extraRoot, { recursive: true })
    await updateAppConfig({ scanner: { extraSources: [extraSource] } })
    expect(await watcher.collectWatchTargets()).toContain(path.resolve(extraSource))

    let calls = 0
    await watcher.startWatcher(() => {
      calls += 1
    })
    await watcher.refreshWatcher()
    await waitFor(() => watcher.getWatcherStatus().active)
    await delay(400)

    await fs.mkdir(path.join(extraSource, 'from-extra'), { recursive: true })
    await fs.writeFile(path.join(extraSource, 'from-extra', 'SKILL.md'), 'hi', 'utf8')
    await waitFor(() => calls > 0, 6000)
  })

  it('watches missing project candidate directories and applies relative ignore rules inside them', async () => {
    const projectDir = path.join(root, 'workspace', 'out', 'project-watch')
    await fs.mkdir(projectDir, { recursive: true })
    await importProject({ path: projectDir, projectType: 'real' })

    let calls = 0
    await watcher.startWatcher(() => {
      calls += 1
    })
    await waitFor(() => watcher.getWatcherStatus().active)
    await delay(400)

    // 项目路径含 out：.writ 内正常文件仍应触发刷新。
    await fs.writeFile(path.join(projectDir, '.writ', 'marker.txt'), 'one', 'utf8')
    await waitFor(() => calls > 0, 6000)

    // .writ/node_modules 是相对受监根内的忽略段，不应触发刷新。
    const beforeIgnored = calls
    await fs.mkdir(path.join(projectDir, '.writ', 'node_modules', 'pkg'), { recursive: true })
    await fs.writeFile(path.join(projectDir, '.writ', 'node_modules', 'pkg', 'index.js'), 'x', 'utf8')
    await delay(1000)
    expect(calls).toBe(beforeIgnored)

    // 缺失的项目候选目录 .claude/skills 创建后应能被感知。
    const beforeMissing = calls
    await fs.mkdir(path.join(projectDir, '.claude', 'skills', 'demo'), { recursive: true })
    await fs.writeFile(path.join(projectDir, '.claude', 'skills', 'demo', 'SKILL.md'), 'hi', 'utf8')
    await waitFor(() => calls > beforeMissing, 6000)
  })

  it('notifies registry/config/injection/plugin file events and pauses when hidden', async () => {
    const events: Array<{ source: string; file?: string }> = []
    await watcher.startWatcher(() => undefined)
    await waitFor(() => watcher.getWatcherStatus().active)
    watcher.startRegistryWatch((event) => {
      events.push(event)
    })
    await delay(400)
    const appData = process.env.WRIT_HOME!
    await fs.mkdir(appData, { recursive: true })
    await fs.writeFile(path.join(appData, 'config.json'), '{"updated":1}\n', 'utf8')
    await waitFor(() => events.some((event) => event.file === 'config.json'), 4000)

    const pluginDir = path.join(process.env.XDG_CONFIG_HOME!, 'opencode', 'plugins')
    await fs.mkdir(pluginDir, { recursive: true })
    await delay(300)
    await fs.writeFile(path.join(pluginDir, 'winged-writ-injection.js'), '// plugin\n', 'utf8')
    await waitFor(() => events.some((event) => event.source === 'plugin'), 4000)

    events.length = 0
    watcher.setWatcherWindowHidden(true)
    expect(watcher.getWatcherStatus()).toMatchObject({ active: false, suspended: true })
    await fs.writeFile(path.join(appData, 'config.json'), '{"updated":2}\n', 'utf8')
    await delay(900)
    expect(events).toEqual([])

    watcher.setWatcherWindowHidden(false)
    await waitFor(() => watcher.getWatcherStatus().active, 4000)
    await fs.writeFile(path.join(appData, 'config.json'), '{"updated":3}\n', 'utf8')
    await waitFor(() => events.some((event) => event.file === 'config.json'), 4000)
  })

  it('serializes refresh/suspend/resume and ignores refresh while suspended without leaking watchers', async () => {
    let calls = 0
    await watcher.startWatcher(() => {
      calls += 1
    })
    await waitFor(() => watcher.getWatcherStatus().active)
    await delay(300)

    const refreshes = Promise.all([watcher.refreshWatcher(), watcher.refreshWatcher(), watcher.refreshWatcher()])
    await refreshes
    expect(watcher.getWatcherStatus().active).toBe(true)

    // 在途 refresh 与 suspend 并发：suspend 等待刷新结束并确保 watcher 关闭。
    const inFlightRefresh = watcher.refreshWatcher()
    const suspend = watcher.suspendWatcher()
    await Promise.all([inFlightRefresh, suspend])
    expect(watcher.getWatcherStatus()).toMatchObject({ active: false, suspended: true })

    // suspended 期间 refresh 被忽略；文件变化不应触发回调。
    await watcher.refreshWatcher()
    await delay(200)
    await fs.mkdir(path.join(xdgOpencodeDir, 'skills', 'during-suspend'), { recursive: true })
    await fs.writeFile(path.join(xdgOpencodeDir, 'skills', 'during-suspend', 'SKILL.md'), 'x', 'utf8')
    await delay(900)
    expect(calls).toBe(0)

    // 重复 resume 先关闭再重建，恢复后能继续收到变化。
    await Promise.all([watcher.resumeWatcher(), watcher.resumeWatcher()])
    expect(watcher.getWatcherStatus()).toMatchObject({ active: true, suspended: false })
    await delay(500)
    const beforeResumeEvent = calls
    await fs.mkdir(path.join(xdgOpencodeDir, 'skills', 'after-resume'), { recursive: true })
    await fs.writeFile(path.join(xdgOpencodeDir, 'skills', 'after-resume', 'SKILL.md'), 'y', 'utf8')
    await waitFor(() => calls > beforeResumeEvent, 6000)
  })
})

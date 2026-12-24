import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'

const root = path.join(os.tmpdir(), `writ-cli-${randomUUID()}`)
const appHome = path.join(root, 'appdata')
const xdgConfig = path.join(root, 'xdg')
const homeDir = path.join(root, 'home')
const emptyBin = path.join(root, 'empty-bin')
process.env.WRIT_HOME = appHome
process.env.XDG_CONFIG_HOME = xdgConfig
process.env.USERPROFILE = homeDir
process.env.HOME = homeDir
process.env.PATH = emptyBin

await fs.mkdir(emptyBin, { recursive: true })
await fs.mkdir(path.join(xdgConfig, 'opencode', 'skills'), { recursive: true })

const cli = await import('../../src/cli/index.js')
const projects = await import('../../src/core/projects.js')
const scanner = await import('../../src/core/scanner.js')
const db = await import('../../src/core/db.js')
const injection = await import('../../src/core/skill-injection.js')

const tsxCli = path.resolve('node_modules', 'tsx', 'dist', 'cli.mjs')
const cliEntry = path.resolve('src', 'cli', 'index.ts')

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}

function runCli(args: string[], cwd = process.cwd()): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, cliEntry, ...args], {
      cwd,
      env: {
        ...process.env,
        WRIT_HOME: appHome,
        XDG_CONFIG_HOME: xdgConfig,
        USERPROFILE: homeDir,
        HOME: homeDir,
        PATH: emptyBin,
        NODE_NO_WARNINGS: '1'
      },
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true })
})

describe('CLI 版本、枚举、退出码与项目解析', () => {
  it('Node 最低版本统一为 22.13.0', () => {
    expect(cli.MIN_NODE_VERSION).toBe('22.13.0')
    expect(cli.isSupportedNodeVersion('22.12.9')).toBe(false)
    expect(cli.isSupportedNodeVersion('22.13.0')).toBe(true)
    expect(cli.isSupportedNodeVersion('23.0.0')).toBe(true)
    expect(cli.isSupportedNodeVersion('24.14.0')).toBe(true)
    expect(() => cli.assertSupportedNodeVersion('22.12.9')).toThrow(/22\.13/)
    expect(() => cli.assertSupportedNodeVersion('22.13.0')).not.toThrow()
  })

  it('枚举校验在调用 core 前拒绝非法值', () => {
    expect(cli.parseEnumOption('--type', undefined, cli.CliProjectTypeSchema, 'real')).toBe('real')
    expect(cli.parseEnumOption('--type', 'coursework', cli.CliProjectTypeSchema, 'real')).toBe('coursework')
    expect(() => cli.parseEnumOption('--type', 'nope', cli.CliProjectTypeSchema, 'real')).toThrow(
      /real \| coursework \| experiment \| other/
    )
    expect(() => cli.parseEnumOption('--scope', 'all', cli.CliScopeSchema, 'global')).toThrow(/global \| project/)
    expect(() => cli.parseEnumOption('--template', 'x', cli.CliTemplateSchema, 'blank')).toThrow()
    expect(() => cli.parseEnumOption('--target', 'x', cli.CliRestoreTargetSchema, 'original')).toThrow()
    expect(() => cli.parseEnumOption('--conflict', 'x', cli.CliRestoreConflictSchema, 'skip')).toThrow()
  })

  it('verify 通过判定与校验退出码 helper', () => {
    expect(cli.isSkillValidationPassed({ ok: true })).toBe(true)
    expect(cli.isSkillValidationPassed({ ok: false })).toBe(false)
    expect(cli.isVerificationPassed({ state: 'synced' })).toBe(true)
    expect(cli.isVerificationPassed({ state: 'conflict' })).toBe(false)
    expect(cli.isVerificationPassed({ state: 'error' })).toBe(false)
    expect(cli.isVerificationPassed({ state: 'disabled' })).toBe(false)
    expect(cli.isVerificationPassed({ state: 'synced', staticIssues: ['x'] })).toBe(false)
    expect(cli.isVerificationPassed({ state: 'synced', missingActiveSkillIds: ['x'] })).toBe(false)
    expect(cli.isVerificationPassed({ state: 'synced', stillVisibleInactiveSkillIds: ['x'] })).toBe(false)
    expect(cli.isVerificationPassed({ state: 'synced', unexpectedVisibleSkillIds: ['x'] })).toBe(false)
  })

  it('doctor 读取日志里的最近 ERROR 行', async () => {
    const logsDir = path.join(appHome, 'logs')
    await fs.mkdir(logsDir, { recursive: true })
    const lines = [
      '2026-12-21T00:00:00.000Z [INFO] 启动',
      '2026-12-21T00:00:01.000Z [ERROR] 第一条错误',
      '2026-12-21T00:00:02.000Z [WARN] 警告',
      '2026-12-21T00:00:03.000Z [ERROR] 第二条错误',
      '2026-12-21T00:00:04.000Z [ERROR] 第三条错误'
    ]
    await fs.writeFile(path.join(logsDir, 'app.log'), `${lines.join('\n')}\n`, 'utf8')
    const errors = await cli.readRecentLogErrors(2)
    expect(errors).toEqual([
      '2026-12-21T00:00:03.000Z [ERROR] 第二条错误',
      '2026-12-21T00:00:04.000Z [ERROR] 第三条错误'
    ])
  })

  it('统一项目解析支持 ID、登记路径与向上发现', async () => {
    const workspace = path.join(root, 'workspace')
    await fs.mkdir(workspace, { recursive: true })
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'cli-resolve-demo',
      projectType: 'real'
    })
    const subdir = path.join(project.path, 'src', 'nested')
    await fs.mkdir(subdir, { recursive: true })

    expect((await cli.resolveProjectArg(project.id)).id).toBe(project.id)
    expect((await cli.resolveProjectArg(project.path)).id).toBe(project.id)
    expect((await cli.resolveProjectArg(undefined, subdir)).id).toBe(project.id)
    expect((await cli.resolveProjectOptional(undefined, workspace))).toBeUndefined()
    expect(await cli.resolveProjectIdForLifecycle(undefined, subdir)).toBe(project.id)
    await expect(cli.resolveProjectArg('missing-project')).rejects.toThrow(/项目不存在/)
  })

  it('spawn: 非法 --type/--scope 退出非 0 且不落盘', async () => {
    const badType = await runCli(['projects', 'create', 'bad-type-project', '--type', 'nope', '--json'])
    expect(badType.code).not.toBe(0)
    expect(badType.stderr).toContain('--type')

    const list = await runCli(['projects', 'list', '--json'])
    expect(list.code).toBe(0)
    const listed = JSON.parse(list.stdout) as Array<{ name: string; path: string }>
    expect(listed.some((item) => item.name === 'bad-type-project' || item.path.includes('bad-type-project'))).toBe(false)

    const badScope = await runCli(['backup', 'create', '--scope', 'nope', '--json'])
    expect(badScope.code).not.toBe(0)
    expect(badScope.stderr).toContain('--scope')

    const backups = await runCli(['backup', 'list', '--json'])
    expect(backups.code).toBe(0)
    expect(JSON.parse(backups.stdout)).toEqual([])
  })

  it('spawn: skills validate 未通过退出非 0（--json 同样生效），通过退出 0', async () => {
    const invalidDir = path.join(xdgConfig, 'opencode', 'skills', 'invalid-skill')
    await fs.mkdir(invalidDir, { recursive: true })
    await fs.writeFile(
      path.join(invalidDir, 'SKILL.md'),
      '---\nname: Invalid Skill\ndescription: short\n---\n',
      'utf8'
    )
    const validDir = path.join(xdgConfig, 'opencode', 'skills', 'valid-skill')
    await fs.mkdir(validDir, { recursive: true })
    await fs.writeFile(
      path.join(validDir, 'SKILL.md'),
      '---\nname: Valid Skill\ndescription: 当需要验证 CLI 静态检查成功路径时使用，描述足够清楚\n---\n\n# Valid Skill\n\nUse this skill to validate inputs carefully.\n',
      'utf8'
    )
    const scan = await scanner.scanSkills({ includeBuiltins: false, queryOpencode: false })
    const invalidKey = scan.skills.find((skill) => skill.id === 'invalid-skill')?.key
    const validKey = scan.skills.find((skill) => skill.id === 'valid-skill')?.key
    expect(invalidKey).toBeTruthy()
    expect(validKey).toBeTruthy()

    const failed = await runCli(['skills', 'validate', invalidKey!, '--json'])
    expect(failed.code).toBe(1)
    const failedJson = JSON.parse(failed.stdout)
    expect(failedJson.ok).toBe(false)

    const passed = await runCli(['skills', 'validate', validKey!, '--json'])
    expect(passed.code).toBe(0)
    expect(JSON.parse(passed.stdout).ok).toBe(true)
  })

  it('spawn: skills list 接受项目 ID 并扫描项目技能；recover 子命令可用', async () => {
    const workspace = path.join(root, 'workspace')
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'cli-skills-demo',
      projectType: 'real'
    })
    const skillDir = path.join(project.path, '.opencode', 'skills', 'project-demo')
    await fs.mkdir(skillDir, { recursive: true })
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: Project Demo\ndescription: 当需要在 CLI 技能列表中识别项目技能时使用，用于验证项目 ID 解析\n---\n\n# Project Demo\n\nRun the project skill.\n',
      'utf8'
    )

    const list = await runCli(['skills', 'list', project.id, '--json'])
    expect(list.code, list.stderr).toBe(0)
    const parsed = JSON.parse(list.stdout)
    expect(parsed.skills.some((skill: { id: string; scope: string }) => skill.id === 'project-demo' && skill.scope === 'project')).toBe(true)

    const operations = await runCli(['projects', 'operations', '--json'])
    expect(operations.code).toBe(0)
    expect(JSON.parse(operations.stdout)).toEqual([])

    const recover = await runCli(['projects', 'operations', 'recover', '--json'])
    expect(recover.code, recover.stderr).toBe(0)
    expect(JSON.parse(recover.stdout)).toEqual([])

    const recoverByProject = await runCli(['projects', 'operations', 'recover', project.id, '--json'])
    expect(recoverByProject.code, recoverByProject.stderr).toBe(0)
    expect(JSON.parse(recoverByProject.stdout)).toEqual([])

    const recoverMissing = await runCli(['projects', 'operations', 'recover', 'missing-project', '--json'])
    expect(recoverMissing.code).not.toBe(0)
    expect(recoverMissing.stderr).toContain('项目不存在')
  })

  it('spawn: doctor --json 包含 lastErrors（读取 app.log）与 injection 状态', async () => {
    const logsDir = path.join(appHome, 'logs')
    await fs.mkdir(logsDir, { recursive: true })
    await fs.appendFile(
      path.join(logsDir, 'app.log'),
      '2026-12-21T01:02:03.000Z [ERROR] doctor spawn failure line\n',
      'utf8'
    )
    const result = await runCli(['doctor', '--json'])
    expect(result.code, result.stderr).toBe(0)
    const data = JSON.parse(result.stdout) as {
      lastErrors: string[]
      injection?: { enabled: boolean; pluginPath: string; statePath: string; defaultSkillIds: string[] }
    }
    expect(Array.isArray(data.lastErrors)).toBe(true)
    expect(data.lastErrors.some((line) => line.includes('doctor spawn failure line'))).toBe(true)
    expect(data.injection).toBeTruthy()
    expect(typeof data.injection?.enabled).toBe('boolean')
    expect(typeof data.injection?.pluginPath).toBe('string')
    expect(typeof data.injection?.statePath).toBe('string')
    expect(Array.isArray(data.injection?.defaultSkillIds)).toBe(true)
  })
})

describe('CLI 注入管理与默认技能', () => {
  it('spawn: injection status/sync/repair --json 输出纯 JSON 并修复插件与状态', async () => {
    const statusBefore = await runCli(['injection', 'status', '--json'])
    expect(statusBefore.code, statusBefore.stderr).toBe(0)
    const before = JSON.parse(statusBefore.stdout) as {
      enabled: boolean
      pluginInstalled: boolean
      pluginPath: string
      statePath: string
      defaultSkillIds: string[]
    }
    expect(typeof before.enabled).toBe('boolean')
    expect(typeof before.pluginInstalled).toBe('boolean')
    expect(before.pluginPath).toContain('plugins')
    expect(before.statePath.length).toBeGreaterThan(0)
    expect(Array.isArray(before.defaultSkillIds)).toBe(true)

    const sync = await runCli(['injection', 'sync', '--json'])
    expect(sync.code, sync.stderr).toBe(0)
    const synced = JSON.parse(sync.stdout) as {
      enabled: boolean
      pluginInstalled: boolean
      pluginCurrent: boolean
      stateValid: boolean
      pluginPath: string
      statePath: string
      migration: { migratedProjects: number; cleanedPolicies: number; errors: unknown[] }
    }
    expect(synced.enabled).toBe(true)
    expect(synced.pluginInstalled).toBe(true)
    expect(synced.pluginCurrent).toBe(true)
    expect(synced.stateValid).toBe(true)
    expect(synced.migration).toMatchObject({
      migratedProjects: expect.any(Number),
      cleanedPolicies: expect.any(Number),
      errors: expect.any(Array)
    })
    expect(typeof (synced as { restartRequired?: unknown }).restartRequired).toBe('boolean')
    expect(await pathExists(synced.pluginPath)).toBe(true)
    expect(await pathExists(synced.statePath)).toBe(true)

    const repair = await runCli(['injection', 'repair', '--json'])
    expect(repair.code, repair.stderr).toBe(0)
    const repaired = JSON.parse(repair.stdout) as {
      enabled: boolean
      pluginInstalled: boolean
      pluginCurrent: boolean
      stateValid: boolean
      migration: { migratedProjects: number; cleanedPolicies: number; errors: unknown[] }
    }
    expect(repaired.enabled).toBe(true)
    expect(repaired.pluginInstalled).toBe(true)
    expect(repaired.pluginCurrent).toBe(true)
    expect(repaired.stateValid).toBe(true)
    expect(repaired.migration).toMatchObject({
      migratedProjects: expect.any(Number),
      cleanedPolicies: expect.any(Number),
      errors: expect.any(Array)
    })

    const humanSync = await runCli(['injection', 'sync'])
    expect(humanSync.code, humanSync.stderr).toBe(0)
    expect(humanSync.stdout).toContain('迁移结果')

    const human = await runCli(['injection', 'status'])
    expect(human.code, human.stderr).toBe(0)
    expect(human.stdout).toContain('注入管理')
    expect(human.stdout).toContain('默认技能')

    const restartDenied = await runCli(['injection', 'restart-opencode', '--json'])
    expect(restartDenied.code).not.toBe(0)
    expect(restartDenied.stderr).toContain('--yes')
  })

  it('spawn: default-skills list/set/add/remove/--clear 调用 core 并持久化', async () => {
    const initial = await runCli(['default-skills', 'list', '--json'])
    expect(initial.code, initial.stderr).toBe(0)
    const initialJson = JSON.parse(initial.stdout) as { enabled: boolean; defaultSkillIds: string[] }
    expect(initialJson.enabled).toBe(true)
    expect(Array.isArray(initialJson.defaultSkillIds)).toBe(true)

    const set = await runCli(['default-skills', 'set', 'alpha', 'beta', 'alpha', '--json'])
    expect(set.code, set.stderr).toBe(0)
    expect(JSON.parse(set.stdout)).toEqual({ enabled: true, defaultSkillIds: ['alpha', 'beta'] })

    const added = await runCli(['default-skills', 'add', 'gamma', '--json'])
    expect(added.code, added.stderr).toBe(0)
    expect(JSON.parse(added.stdout)).toEqual({ enabled: true, defaultSkillIds: ['alpha', 'beta', 'gamma'] })

    const removed = await runCli(['default-skills', 'remove', 'beta', '--json'])
    expect(removed.code, removed.stderr).toBe(0)
    expect(JSON.parse(removed.stdout)).toEqual({ enabled: true, defaultSkillIds: ['alpha', 'gamma'] })

    const list = await runCli(['default-skills', 'list', '--json'])
    expect(list.code, list.stderr).toBe(0)
    expect(JSON.parse(list.stdout)).toEqual({ enabled: true, defaultSkillIds: ['alpha', 'gamma'] })

    const cleared = await runCli(['default-skills', 'set', '--clear', '--json'])
    expect(cleared.code, cleared.stderr).toBe(0)
    expect(JSON.parse(cleared.stdout)).toEqual({ enabled: true, defaultSkillIds: [] })

    const missing = await runCli(['default-skills', 'set', '--json'])
    expect(missing.code).not.toBe(0)
    expect(missing.stderr).toContain('--clear')

    const conflicting = await runCli(['default-skills', 'set', 'alpha', '--clear', '--json'])
    expect(conflicting.code).not.toBe(0)
    expect(conflicting.stderr).toContain('--clear')

    const human = await runCli(['default-skills', 'list'])
    expect(human.code, human.stderr).toBe(0)
    expect(human.stdout).toContain('默认技能')

    const restored = await runCli(['default-skills', 'set', 'opencode', 'report', 'browser', '--json'])
    expect(restored.code, restored.stderr).toBe(0)
    expect(JSON.parse(restored.stdout)).toEqual({
      enabled: true,
      defaultSkillIds: ['opencode', 'report', 'browser']
    })
  })

  it('spawn: 只读命令不触发注入迁移，首次写入口才执行幂等迁移', async () => {
    const legacyWorkspace = path.join(root, 'cli-legacy-workspace')
    await fs.mkdir(legacyWorkspace, { recursive: true })
    const project = await projects.createProject({
      parentDir: legacyWorkspace,
      name: 'cli-legacy-project',
      projectType: 'real'
    })
    const manifestPath = path.join(project.path, '.writ', 'project.json')
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>
    await fs.writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          ...manifest,
          injectionSchemaVersion: 0,
          includeBuiltins: false,
          activeSkillIds: []
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    const readOnly = await runCli(['injection', 'status', '--json'])
    expect(readOnly.code, readOnly.stderr).toBe(0)
    expect((JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>).injectionSchemaVersion).toBe(0)

    const write = await runCli(['default-skills', 'add', 'opencode', '--json'])
    expect(write.code, write.stderr).toBe(0)
    expect((JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>).injectionSchemaVersion).toBe(1)
    await runCli(['default-skills', 'remove', 'opencode', '--json'])
  })

  it('spawn: injection remove-plugin 未传 --yes 非零退出且不移除；确认后禁用并移除插件', async () => {
    await injection.setInjectionEnabled(true)
    const sync = await runCli(['injection', 'sync', '--json'])
    expect(sync.code, sync.stderr).toBe(0)
    const synced = JSON.parse(sync.stdout) as { pluginPath: string; pluginInstalled: boolean }
    expect(synced.pluginInstalled).toBe(true)
    expect(await pathExists(synced.pluginPath)).toBe(true)

    const denied = await runCli(['injection', 'remove-plugin', '--json'])
    expect(denied.code).not.toBe(0)
    expect(denied.stderr).toContain('--yes')
    expect(await pathExists(synced.pluginPath)).toBe(true)
    const stillStatus = await runCli(['injection', 'status', '--json'])
    expect(stillStatus.code, stillStatus.stderr).toBe(0)
    const still = JSON.parse(stillStatus.stdout) as { enabled: boolean; pluginInstalled: boolean }
    expect(still.enabled).toBe(true)
    expect(still.pluginInstalled).toBe(true)

    const removed = await runCli(['injection', 'remove-plugin', '--yes', '--json'])
    expect(removed.code, removed.stderr).toBe(0)
    const removedStatus = JSON.parse(removed.stdout) as {
      enabled: boolean
      pluginInstalled: boolean
      pluginPath: string
      stateValid: boolean
      defaultSkillIds: string[]
    }
    expect(removedStatus.enabled).toBe(false)
    expect(removedStatus.pluginInstalled).toBe(false)
    expect(removedStatus.stateValid).toBe(true)
    expect(await pathExists(removedStatus.pluginPath)).toBe(false)

    const human = await runCli(['injection', 'status'])
    expect(human.code, human.stderr).toBe(0)
    expect(human.stdout).toContain('已关闭')

    await injection.setInjectionEnabled(true)
  })
})

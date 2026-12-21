import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { AppError } from '../../src/core/errors.js'
import {
  buildPowerShellCommand,
  buildPowerShellStartArgs,
  buildWindowsTerminalArgs,
  canUseWindowsTerminal,
  openInOpencode,
  quotePowerShellLiteral,
  spawnDetached,
  type DetachedChildLike,
  type DetachedSpawnFn
} from '../../src/main/opencode-launch'

class FakeChild extends EventEmitter implements DetachedChildLike {
  unrefCount = 0

  unref(): void {
    this.unrefCount += 1
  }
}

interface ScheduledEvent {
  event: string
  args: unknown[]
  delayMs?: number
}

function scriptedChild(events: ScheduledEvent[]): FakeChild {
  const child = new FakeChild()
  let elapsed = 0
  for (const item of events) {
    elapsed += item.delayMs ?? 0
    setTimeout(() => child.emit(item.event, ...item.args), elapsed)
  }
  return child
}

describe('opencode launch command building', () => {
  const powerShell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  const bin = 'C:\\Program Files\\OpenCode\\opencode.exe'

  it('quotes PowerShell string literals including apostrophes', () => {
    expect(quotePowerShellLiteral(bin)).toBe(`'${bin}'`)
    expect(quotePowerShellLiteral("C:\\O'Brien\\opencode.exe")).toBe("'C:\\O''Brien\\opencode.exe'")
  })

  it('builds a call-operator command for the binary path', () => {
    expect(buildPowerShellCommand(bin)).toBe(`& '${bin}'`)
  })

  it('builds Windows Terminal args with an explicit PowerShell tab', () => {
    const project = 'D:\\OpenSrc\\my project'
    expect(buildWindowsTerminalArgs(powerShell, bin, project)).toEqual([
      '-w',
      '-1',
      'new-tab',
      '-d',
      project,
      powerShell,
      '-NoLogo',
      '-NoExit',
      '-Command',
      `& '${bin}'`
    ])
  })

  it('builds a detached PowerShell start fallback', () => {
    expect(buildPowerShellStartArgs(powerShell, bin)).toEqual([
      '/d',
      '/s',
      '/c',
      'start',
      '',
      powerShell,
      '-NoLogo',
      '-NoExit',
      '-Command',
      `& '${bin}'`
    ])
  })

  it('skips Windows Terminal for WT metacharacters but keeps safe quoting for & and %', () => {
    expect(canUseWindowsTerminal(powerShell, bin, 'D:\\proj;new-tab')).toBe(false)
    expect(canUseWindowsTerminal(powerShell, bin, 'D:\\proj"evil')).toBe(false)
    expect(canUseWindowsTerminal(powerShell, bin, "D:\\proj\\O'Brien")).toBe(false)
    expect(canUseWindowsTerminal(powerShell, bin, 'D:\\proj\nnext')).toBe(false)
    expect(canUseWindowsTerminal(`${powerShell};calc`, bin, 'D:\\proj')).toBe(false)
    expect(canUseWindowsTerminal(powerShell, `${bin};calc`, 'D:\\proj')).toBe(false)

    expect(canUseWindowsTerminal(powerShell, bin, 'D:\\proj&dir')).toBe(true)
    expect(canUseWindowsTerminal(powerShell, bin, 'D:\\proj\\100%\\app')).toBe(true)
    expect(canUseWindowsTerminal(powerShell, bin, 'D:\\my project')).toBe(true)
    expect(canUseWindowsTerminal(powerShell, "C:\\a&b\\O'Brien\\opencode.exe", 'D:\\proj')).toBe(false)
    expect(canUseWindowsTerminal(powerShell, 'C:\\a&b\\opencode.exe', 'D:\\100%\\proj')).toBe(true)
    expect(buildPowerShellCommand("C:\\a&b\\O'Brien\\opencode.exe")).toBe(
      "& 'C:\\a&b\\O''Brien\\opencode.exe'"
    )
    expect(buildPowerShellCommand('C:\\100%\\opencode.exe')).toBe("& 'C:\\100%\\opencode.exe'")
  })
})

describe('spawnDetached early failure detection', () => {
  const childOptions = {
    cwd: 'D:\\work\\app',
    detached: true as const,
    stdio: 'ignore' as const,
    windowsHide: false as const
  }

  it('rejects on early non-zero exit with a readable message', async () => {
    const spawnFn: DetachedSpawnFn = () =>
      scriptedChild([
        { event: 'spawn', args: [] },
        { event: 'exit', args: [1, null], delayMs: 5 }
      ])
    await expect(
      spawnDetached('wt.exe', ['new-tab'], 'D:\\work\\app', { spawnFn, earlyExitWindowMs: 100 })
    ).rejects.toThrow(/wt\.exe.*退出码 1/)
  })

  it('treats early zero exit as success (Windows Terminal hand-off)', async () => {
    const child = scriptedChild([
      { event: 'spawn', args: [] },
      { event: 'exit', args: [0, null], delayMs: 5 }
    ])
    const spawnFn: DetachedSpawnFn = () => child
    await expect(
      spawnDetached('wt.exe', ['new-tab'], 'D:\\work\\app', { spawnFn, earlyExitWindowMs: 100 })
    ).resolves.toBeUndefined()
    expect(child.unrefCount).toBeGreaterThan(0)
  })

  it('rejects on early abnormal signal exit and spawn errors', async () => {
    const signalSpawn: DetachedSpawnFn = () =>
      scriptedChild([
        { event: 'spawn', args: [] },
        { event: 'exit', args: [null, 'SIGTERM'], delayMs: 5 }
      ])
    await expect(
      spawnDetached('wt.exe', [], 'D:\\work\\app', { spawnFn: signalSpawn, earlyExitWindowMs: 100 })
    ).rejects.toThrow(/SIGTERM/)

    const errorSpawn: DetachedSpawnFn = () =>
      scriptedChild([{ event: 'error', args: [new Error('EPERM')] }])
    await expect(
      spawnDetached('wt.exe', [], 'D:\\work\\app', { spawnFn: errorSpawn, earlyExitWindowMs: 100 })
    ).rejects.toThrow(/EPERM/)

    const throwSpawn: DetachedSpawnFn = () => {
      throw new Error('spawn failed')
    }
    await expect(
      spawnDetached('wt.exe', [], 'D:\\work\\app', { spawnFn: throwSpawn, earlyExitWindowMs: 100 })
    ).rejects.toThrow(/spawn failed/)
  })

  it('resolves once the process stays alive past the early-exit window', async () => {
    const child = scriptedChild([{ event: 'spawn', args: [] }])
    const spawnFn: DetachedSpawnFn = () => child
    await expect(
      spawnDetached('wt.exe', [], 'D:\\work\\app', { spawnFn, earlyExitWindowMs: 20 })
    ).resolves.toBeUndefined()
    expect(child.unrefCount).toBeGreaterThan(0)
    expect(childOptions.detached).toBe(true)
  })
})

describe('openInOpencode fallback', () => {
  const powerShell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  const terminal = 'C:\\Windows\\Apps\\wt.exe'
  const bin = 'C:\\Program Files\\OpenCode\\opencode.exe'
  const comspec = 'cmd.exe'

  function options(spawnFn: DetachedSpawnFn, overrides: Record<string, unknown> = {}) {
    return {
      pathExists: async () => true,
      resolveBin: async () => bin,
      resolvePowerShell: async () => powerShell,
      resolveWindowsTerminal: async () => terminal,
      comspec,
      spawnFn,
      earlyExitWindowMs: 20,
      ...overrides
    }
  }

  it('falls back to standalone PowerShell when the project path contains a semicolon', async () => {
    const calls: Array<{ command: string; args: string[] }> = []
    const spawnFn: DetachedSpawnFn = (command, args) => {
      calls.push({ command, args })
      return scriptedChild([{ event: 'spawn', args: [] }])
    }
    await openInOpencode('D:\\projects\\proj;new-tab', options(spawnFn))
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe(comspec)
    expect(calls[0].args).toEqual(buildPowerShellStartArgs(powerShell, bin))
  })

  it('skips Windows Terminal for quoted paths and uses WT for & and % paths', async () => {
    const calls: Array<{ command: string; args: string[] }> = []
    const spawnFn: DetachedSpawnFn = (command, args) => {
      calls.push({ command, args })
      return scriptedChild([
        { event: 'spawn', args: [] },
        { event: 'exit', args: [0, null], delayMs: 2 }
      ])
    }
    await openInOpencode("D:\\projects\\O'Brien", options(spawnFn))
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe(comspec)

    calls.length = 0
    const ampPercentPath = 'D:\\projects\\a&b\\100%\\app'
    await openInOpencode(ampPercentPath, options(spawnFn))
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe(terminal)
    expect(calls[0].args[4]).toBe(ampPercentPath)
  })

  it('falls back to PowerShell when wt.exe exits early with non-zero code', async () => {
    const calls: Array<{ command: string; args: string[] }> = []
    const spawnFn: DetachedSpawnFn = (command, args) => {
      calls.push({ command, args })
      if (command === terminal) {
        return scriptedChild([
          { event: 'spawn', args: [] },
          { event: 'exit', args: [1, null], delayMs: 2 }
        ])
      }
      return scriptedChild([{ event: 'spawn', args: [] }])
    }
    await openInOpencode('D:\\work\\app', options(spawnFn))
    expect(calls.map((call) => call.command)).toEqual([terminal, comspec])
    expect(calls[1].args).toEqual(buildPowerShellStartArgs(powerShell, bin))
  })

  it('throws a readable error when the final launch command fails', async () => {
    let count = 0
    const spawnFn: DetachedSpawnFn = () => {
      count += 1
      return scriptedChild([
        { event: 'spawn', args: [] },
        { event: 'exit', args: [3, null], delayMs: 2 }
      ])
    }
    let caught: unknown
    try {
      await openInOpencode('D:\\work\\app', options(spawnFn))
    } catch (error) {
      caught = error
    }
    expect(count).toBe(2)
    expect(caught).toBeInstanceOf(AppError)
    expect((caught as AppError).code).toBe('OPENCODE_LAUNCH_FAILED')
    expect((caught as AppError).message).toContain('退出码 3')
  })
})

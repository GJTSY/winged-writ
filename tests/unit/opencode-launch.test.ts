import { describe, expect, it } from 'vitest'
import {
  buildPowerShellCommand,
  buildPowerShellStartArgs,
  buildWindowsTerminalArgs,
  quotePowerShellLiteral
} from '../../src/main/opencode-launch'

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
})
